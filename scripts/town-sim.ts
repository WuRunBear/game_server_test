/**
 * Headless town simulation lab.
 *
 * Runs the real town game definition + WorldServer (no sockets) for N simulated
 * days with an isolated `createTownGame({ seed, counts })` configuration. A
 * single silent observer participant is attached to capture emitted events
 * (town-day/town-phase/town-weather/town-event kinds) and to verify the join
 * `map`/`content` payloads; the observer spawns one `visitor` entity at the
 * plaza. All simulation state is read directly from the world.
 *
 * With `--record <path>` it streams a JSONL trace: a `meta` line (config, seed,
 * map payload) followed by `sample` lines at tick 0, every `sampleEveryTicks`
 * ticks, and a final sample at the end of the run (see docs/town.md).
 *
 * Usage:
 *   pnpm exec tsx scripts/town-sim.ts --days 3
 *   pnpm exec tsx scripts/town-sim.ts --days 3 --json
 *   pnpm exec tsx scripts/town-sim.ts --days 5 --record /tmp/town-trace.jsonl
 *   pnpm exec tsx scripts/town-sim.ts --days 1 --residents 12 --wildlife 10 --domestic 8
 *   pnpm exec tsx scripts/town-sim.ts --help
 *
 * Exit codes: 0 success, 2 invalid arguments, 1 runtime error.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  ACTIVITY_CODES,
  ANIMAL_GENE_LOCI,
  AnimalGenome,
  AnimalInfo,
  AnimalLifecycle,
  AnimalState,
  DEFAULT_DOMESTIC_COUNT,
  DEFAULT_RESIDENT_COUNT,
  DEFAULT_TOWN_MUTATION_RATE,
  DEFAULT_TOWN_SEED,
  DEFAULT_WILDLIFE_COUNT,
  DOMESTIC_SPECIES,
  EMOTION_KEYS,
  Emotions,
  FORAGE_BIOMES,
  MAX_DOMESTIC_COUNT,
  MAX_RESIDENT_COUNT,
  MAX_WILDLIFE_COUNT,
  RESIDENT_GENE_LOCI,
  RESIDENT_ROLES,
  MEMORY_KINDS,
  MEMORY_MAX_ENTRIES,
  RELATIONSHIP_KINDS,
  RELATIONSHIP_MAX_EDGES,
  SKILL_IDS,
  CROP_KINDS,
  GOOD_IDS,
  GOOD_DEFS,
  ResidentDirective,
  ResidentEconomy,
  ResidentFamily,
  ResidentGenome,
  ResidentHealth,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMemory,
  ResidentNeeds,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  ResidentVisitorBonds,
  TownCrops,
  TownDemography,
  TownHazards,
  TownHealth,
  TownSecurity,
  TOWN_TICKS_PER_DAY,
  TownAIStats,
  TownClock,
  TownEconomy,
  TownEcology,
  TownForage,
  TownInteriors,
  TownStats,
  TownWeather,
  TILE_FARMLAND,
  VISITOR_BOND_MAX_EDGES,
  VisitorIndoor,
  VisitorInfo,
  VisitorProfile,
  VisitorQuests,
  WILDLIFE_SPECIES,
  auditTownMoney,
  allHomeInteriorDefs,
  applyTownMapDelta,
  homeTierCapacity,
  interiorDefForWorld,
  summarizeTownInteraction,
  summarizeTownInteriors,
  summarizeEcology,
  type TownInteractionSummary,
  type TownInteriorSummary,
  priceBounds,
  ageClassFor,
  allocateSpeciesCounts,
  buildTownMapPayload,
  clockForTick,
  createTownGame,
  expressAnimalGenome,
  expressResidentGenome,
  generateTownMap,
  classifyRelationship,
  rolePrimarySkillFor,
  skillLevel,
  topSkills,
  homeHouseholdNumber,
  initialResidentRoleCounts,
  isWeekendDay,
  isWalkableTile,
  isWorkerRole,
  weekdayForDay,
  weatherForTick,
  WORKER_ROLES,
  HAZARD_KINDS,
  ILLNESS_KINDS,
  INCIDENT_KINDS,
  SEASON_DAYS,
  SEASONS,
  temperatureBandFor,
  type ActivityCode,
  type AgeGroup,
  type HazardKind,
  type IncidentKind,
  type IllnessKind,
  type Season,
  type MemoryKind,
  type RelationshipKind,
  type ResidentMemoryComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
  type SkillId,
  type AnimalAgeClass,
  type AnimalGeneLocus,
  type AnimalGenomeComponent,
  type AnimalLifecycleComponent,
  type BrainMode,
  type EmotionKey,
  type EmotionsComponent,
  type ForageBiome,
  type GoalCode,
  type CropKind,
  type GoodId,
  type ResidentFamilyComponent,
  type ResidentGeneLocus,
  type ResidentLifecycleComponent,
  type ResidentRole,
  type ResidentSex,
  type TownAnimalHistorySample,
  type TownCropsComponent,
  type TownEconomyComponent,
  type TownEcologyComponent,
  type TownForageComponent,
  type TownHazardsComponent,
  type TownAIStatsComponent,
  type TownClockComponent,
  type TownMap,
  type TownPhase,
  type TownSecurityComponent,
  type TownStatsComponent,
  type SecurityIncident,
  type WeatherKind,
} from "../games/town/index.js";
import { silentLogger } from "../src/core/logger.js";
import type { World } from "../src/core/world.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";

export const TOWN_TRACE_VERSION = 1;
export const DEFAULT_SAMPLE_EVERY_TICKS = 120;
export const DEFAULT_TOWN_SIM_DAYS = 3;
export const DEFAULT_TOWN_SIM_TICK_RATE = 20;
export const TOWN_SIM_WORLD_ID = "town-sim";

const MAX_SIM_DAYS = 365;
const OBSERVER_PARTICIPANT_KEY = "town-sim-observer";
const OBSERVER_CONNECTION_ID = "town-sim-observer-conn";
const NEED_KEYS = ["hunger", "thirst", "energy", "social", "hygiene"] as const;
const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const BASE_TOWN_EVENT_KINDS = [
  "work",
  "meal",
  "social",
  "shelter",
  "hunt",
  "birth",
  "death",
  "resident-born",
  "resident-died",
  "marriage",
  "resident-aged",
  "relationship",
  "housing",
  "hazard",
  "illness",
  "clinic",
  "incident",
  "security",
] as const;

type NeedKey = (typeof NEED_KEYS)[number];
type EmotionAverages = Record<EmotionKey, number>;

// ---------------------------------------------------------------------------
// Public option / result types
// ---------------------------------------------------------------------------

export interface TownSimCliOptions {
  days: number;
  residents: number;
  wildlife: number;
  domestic: number;
  seed: number;
  sampleEvery: number;
  recordPath?: string;
  quiet: boolean;
  json: boolean;
  help: boolean;
}

export interface TownSimOptions {
  /** Simulated in-game days (1..365). Default 3. */
  days?: number;
  /** Residents to spawn (1..200). Default 50. */
  residents?: number;
  /** Wild animals to spawn (0..400). Default 100. */
  wildlife?: number;
  /** Domestic animals to spawn (0..300). Default 60. */
  domestic?: number;
  /** Non-negative safe integer seed. Default the town default (7377360). */
  seed?: number;
  /** Per-allele mutation rate 0..1; defaults to DEFAULT_TOWN_MUTATION_RATE (lab is isolated from env). */
  mutationRate?: number;
  /** Sampling/metrics interval in ticks (positive integer). Default 120. */
  sampleEvery?: number;
  /** Write a JSONL trace to this path (parent dirs created; truncated). */
  recordPath?: string;
  /** Called after each simulated day completes (used by the CLI for progress lines). */
  onDay?: (metrics: TownDayMetrics) => void;
}

export interface TownNeedsAverages {
  hunger: number;
  thirst: number;
  energy: number;
  social: number;
  hygiene: number;
}

export interface TownNeedsStats {
  avg: TownNeedsAverages;
  min: TownNeedsAverages;
  max: TownNeedsAverages;
}

export interface TownEmotionsAverages {
  fear: number;
  joy: number;
  anger: number;
  sadness: number;
  disgust: number;
}

export interface TownEmotionsStats {
  avg: TownEmotionsAverages;
  min: TownEmotionsAverages;
  max: TownEmotionsAverages;
}

export interface TownSocietyMemorySummary {
  total: number;
  avgPerResident: number;
  maxPerResident: number;
  capacity: number;
  avgImportance: number;
  kinds: Record<string, number>;
}

export interface TownSocietyRelationshipSummary {
  edges: number;
  avgPerResident: number;
  maxPerResident: number;
  maxEdges: number;
  avgAffection: number;
  avgTrust: number;
  avgFamiliarity: number;
  avgConflict: number;
  /** Directed friend + close_friend edges. */
  friends: number;
  /** Directed close_friend edges (subset of friends). */
  closeFriends: number;
  rivals: number;
}

export interface TownSocietySkillSummary {
  avgBySkill: Record<SkillId, number>;
  topSkills: Array<{ id: SkillId; avg: number }>;
  avgRoleSkill: number;
  avgSocial: number;
  avgLearning: number;
  maxLevel: number;
}

export interface TownSocietyStatsSnapshot {
  memoriesRecorded: number;
  memoriesForgotten: number;
  friendshipsFormed: number;
  conflicts: number;
  skillLevelUps: number;
  relationshipEdgesFormed: number;
  relationshipEdgesPruned: number;
}

export interface TownSocietySummary {
  memories: TownSocietyMemorySummary;
  relationships: TownSocietyRelationshipSummary;
  skills: TownSocietySkillSummary;
  stats: TownSocietyStatsSnapshot;
}

export interface TownResidentSample {
  id: string;
  name: string;
  role: ResidentRole;
  ageGroup: AgeGroup;
  sex: ResidentSex;
  ageDays: number;
  generation: number;
  spouseId: string | null;
  childrenCount: number;
  activity: ActivityCode;
  goal: GoalCode;
  brain: BrainMode;
  placeId: string | null;
  indoor: boolean;
  needs: TownNeedsAverages;
  emotions: TownEmotionsAverages;
  memoryCount: number;
  relationshipCount: number;
  friendCount: number;
  rivalCount: number;
  avgAffection: number;
  avgTrust: number;
  topSkill: { id: SkillId; level: number } | null;
  roleSkill: number;
  socialSkill: number;
  /** Current wallet in coins (economy). */
  wallet: number;
  /** Health/illness state (roadmap 2.4). */
  health: number;
  immunity: number;
  illnessKind: string | null;
  illnessSeverity: number;
  illnessTreated: boolean;
  symptomatic: boolean;
  x: number;
  y: number;
}


export interface TownResidentLifecycleSummary {
  population: number;
  ageGroups: Record<AgeGroup, number>;
  sex: { male: number; female: number };
  generations: {
    min: number;
    max: number;
    mean: number;
    maxGeneration: number;
    counts: Record<string, number>;
  };
  households: number;
  couples: number;
  pregnancies: number;
  occupations: Record<string, number>;
  targetOccupations: Record<string, number>;
  missingWorkerRoles: string[];
}

export interface TownAnimalAgeClasses {
  juvenile: number;
  adult: number;
  elder: number;
}

export interface TownAnimalGenerations {
  min: number;
  max: number;
  mean: number;
  maxGeneration: number;
  counts: Record<string, number>;
}

export interface PhenotypeStat {
  avg: number;
  min: number;
  max: number;
}

export type PhenotypeStats = Record<AnimalGeneLocus, PhenotypeStat>;
export type PhenotypeAverages = Record<AnimalGeneLocus, number>;

export interface TownAnimalPhenotypes {
  overall: PhenotypeStats;
  wild: PhenotypeStats;
  domestic: PhenotypeStats;
  /** Per-species mean expressed phenotype (0..1) per locus. */
  bySpecies: Record<string, PhenotypeAverages>;
}

export interface TownEcologySummary {
  plantBiomass: number;
  plantPatches: number;
  soilWaterMean: number;
  soilNutrientsMean: number;
  litter: number;
  fungi: number;
  plantBirths: number;
  plantDeaths: number;
  decomposed: number;
  grazed: number;
  /** soil nutrients + litter + fungi + plant nutrient-equivalent (0.4 per biomass). */
  nutrientTotal: number;
  valid: boolean;
}

export interface TownForageSummary {
  totalBiomass: number;
  totalCapacity: number;
  pools: Record<ForageBiome, { biomass: number; capacity: number }>;
  ecology: TownEcologySummary | null;
}

export interface TownWalletSummary {
  total: number;
  avg: number;
  median: number;
  min: number;
  max: number;
  zero: number;
}

export interface TownCropSummary {
  plots: number;
  growing: number;
  ripe: number;
  fallow: number;
  byCrop: Record<CropKind, number>;
  avgGrowth: number;
  avgHealth: number;
}

export interface TownEconomySummary {
  moneySupply: number;
  totalMoney: number;
  initialMoney: number;
  conserved: boolean;
  accounts: {
    residents: number;
    visitors: number;
    market: number;
    workplaces: number;
    treasury: number;
    external: number;
  };
  wallets: TownWalletSummary;
  prices: Record<GoodId, number>;
  priceIndex: number;
  stocks: Record<GoodId, number>;
  householdsFood: number;
  crops: TownCropSummary;
}

export interface TownHazardView {
  kind: HazardKind;
  severity: number;
  startDay: number;
  endDay: number;
}

export interface TownEnvironmentSummary {
  season: Season;
  year: number;
  dayOfSeason: number;
  temperature: number;
  temperatureBand: string;
  hazard: TownHazardView | null;
  hazardsStarted: number;
  hazardDays: number;
}

export interface TownHealthSummary {
  avgHealth: number;
  minHealth: number;
  maxHealth: number;
  avgImmunity: number;
  sick: number;
  symptomatic: number;
  incubating: number;
  illnesses: number;
  recoveries: number;
  illnessDeaths: number;
  clinicVisits: number;
}

export interface TownIncidentView {
  id: string;
  kind: IncidentKind;
  day: number;
  placeId: string;
  severity: number;
  status: string;
  victimId: string | null;
  otherId: string | null;
  responderId: string | null;
  reportedTick: number;
  resolveTick: number;
  resolvedTick: number | null;
  lossCoins: number;
  injuryHealthLoss: number;
}

export interface TownSecuritySummary {
  level: number;
  activeIncident: TownIncidentView | null;
  lastIncident: TownIncidentView | null;
  lastIncidentDay: number;
  cooldownUntilDay: number;
  patrols: number;
  incidents: number;
  resolved: number;
  prevented: number;
}

export interface TownResidentTemperamentSummary {
  avg: Record<ResidentGeneLocus, number>;
  min: Record<ResidentGeneLocus, number>;
  max: Record<ResidentGeneLocus, number>;
}

export interface TownAnimalCounts {
  total: number;
  wildlife: number;
  domestic: number;
  wildBySpecies: Record<string, number>;
  domesticBySpecies: Record<string, number>;
  ageClasses: TownAnimalAgeClasses;
  ageClassesBySpecies: Record<string, TownAnimalAgeClasses>;
  generations: TownAnimalGenerations;
  phenotypes: TownAnimalPhenotypes;
}

export interface TownDayAnimals extends TownAnimalCounts {
  minTotal: number;
  maxTotal: number;
  minWildlife: number;
  maxWildlife: number;
  minDomestic: number;
  maxDomestic: number;
}

export type TownEventCounts = Record<string, number>;

export interface TownInvariantReport {
  /** Number of observations (initial + sampled + day-end) checked. */
  samples: number;
  /** Spatial entities (residents + animals + visitor) missing a transform. */
  missingTransforms: number;
  /** Spatial entities (residents + animals + visitor) outside map bounds or non-finite. */
  outOfBounds: number;
  /** Resident observations whose floor tile is not walkable. */
  unwalkableResidents: number;
  /** Animal observations whose floor tile is not walkable. */
  unwalkableAnimals: number;
  /** Individual need values that are not integers in 0..100. */
  invalidNeeds: number;
  /** Observations where the live resident count differed from TownStats.residents. */
  residentCountMismatch: number;
  /** Observations where live residents exceeded the hard population cap. */
  residentCountOverCap: number;
  /** Residents with missing/invalid lifecycle or family components. */
  invalidResidentLifecycles: number;
  /** Species observations where the live count exceeded its hard population cap. */
  speciesOverBase: number;
  /** Observations where total live animals exceeded the hard global population cap. */
  animalCountOverBase: number;
  /** Animals with invalid genome alleles/metadata. */
  invalidGenomes: number;
  /** Animals with invalid lifecycle/vitals state. */
  invalidLifecycles: number;
  /** Missing/invalid TownForage component or pools. */
  invalidForage: number;
  /** Missing/invalid TownEcology local grid (lengths/ranges/summary mismatch). */
  invalidEcology: number;
  /** Missing/invalid ResidentMemory entries. */
  invalidMemory: number;
  /** Residents whose memory list exceeds MEMORY_MAX_ENTRIES. */
  memoryOverCapacity: number;
  /** Missing/invalid ResidentRelationships edges. */
  invalidRelationships: number;
  /** Residents whose relationship edge list exceeds RELATIONSHIP_MAX_EDGES. */
  relationshipOverCapacity: number;
  /** Relationship edges referencing a dead/unknown resident id. */
  relationshipsWithDeadEdges: number;
  /** Missing/invalid ResidentSkills values. */
  invalidSkills: number;
  /** Invalid economy state (missing/negative/non-finite money, bad prices/stocks, broken conservation). */
  invalidEconomy: number;
  /** Missing/invalid crop plots (stage/crop mismatch, out-of-range growth/health, non-farmland tile). */
  invalidCrops: number;
  /** Missing/invalid TownInteriors state (rooms/tiers/ranges/furniture). */
  invalidInteriors: number;
  /** Homes with living residents above their tier capacity. */
  homeOverCapacity: number;
  /** VisitorIndoor entries referencing unknown buildings or invalid positions. */
  visitorsIndoorInvalid: number;
  /** Missing/invalid visitor profile, inventory, quests or visitor bond state (incl. non-conserved visitor wallets). */
  invalidInteraction: number;
  /** Missing/invalid TownHazards state (season/date/temperature/hazard window). */
  invalidHazards: number;
  /** Missing/invalid ResidentHealth/TownHealth state (ranges, illness fields). */
  invalidHealth: number;
  /** Missing/invalid TownSecurity state (level, incidents, ranges). */
  invalidSecurity: number;
  /** True when every violation counter above is zero. */
  ok: boolean;
}

export interface TownDayMetrics {
  /** 1-based simulated day index (day 1 spans ticks 0..TOWN_TICKS_PER_DAY-1; its end tick is TOWN_TICKS_PER_DAY). */
  day: number;
  weekday: number;
  weekend: boolean;
  startTick: number;
  /** World tick after the day's last step (== day * TOWN_TICKS_PER_DAY; start of the next day 00:00). */
  endTick: number;
  /** Weather kind on the day's last calendar tick. */
  weather: WeatherKind;
  /** Consecutive distinct weather kinds across the day's calendar ticks. */
  weatherSequence: WeatherKind[];
  residents: number;
  /** Activity histogram summed over all resident observations collected during the day. */
  activityCounts: Record<ActivityCode, number>;
  /** Resident activity counts at the end-of-day snapshot. */
  endActivities: Record<ActivityCode, number>;
  /** Number of state observations aggregated into this day's histogram/observedNeeds. */
  observations: number;
  /** Needs stats across residents at the end-of-day snapshot. */
  needs: TownNeedsStats;
  /** Needs stats across every resident observation collected during the day. */
  observedNeeds: TownNeedsStats;
  /** Emotions stats across every resident observation collected during the day. */
  observedEmotions: TownEmotionsStats;
  /** Emotions averages at the end-of-day snapshot. */
  endEmotions: TownEmotionsAverages;
  brainCounts: { bt: number; ai: number };
  aiDirectives: number;
  animals: TownDayAnimals;
  /** End-of-day forage biomass pools and capacities. */
  forage: TownForageSummary;
  /** End-of-day resident genome temperament averages. */
  residentTemperament: TownResidentTemperamentSummary;
  /** End-of-day human lifecycle/demography summary. */
  residentLifecycle: TownResidentLifecycleSummary;
  /** End-of-day long-term memory/relationship/skill summary. */
  society: TownSocietySummary;
  /** End-of-day economy accounts/wallets/prices/stocks/crops summary. */
  economy: TownEconomySummary;
  /** End-of-day interiors/housing aggregate summary. */
  interiors: TownInteriorSummary;
  /** End-of-day visitor interaction aggregate summary (profiles/quests/bonds). */
  interaction: TownInteractionSummary;
  /** End-of-day season/temperature/hazard summary. */
  environment: TownEnvironmentSummary;
  /** End-of-day health/illness/clinic summary. */
  health: TownHealthSummary;
  /** End-of-day security/incident summary. */
  security: TownSecuritySummary;
  entityTotal: number;
  /** End-of-day serialized snapshot size (deterministic; includes observer visitor entity). */
  snapshotBytes: number;
  /** Emitted event counts attributed to the stepping of this day (join map/content excluded). */
  events: TownEventCounts;
  stats: TownStatsComponent;
  aiStats: TownAIStatsComponent;
  /** Wall-clock time spent inside server.step() for this day (non-deterministic). */
  elapsedMs: number;
  /** elapsedMs / TOWN_TICKS_PER_DAY rounded to 3 decimals (non-deterministic). */
  msPerTick: number;
}

export interface TownSimObserverInfo {
  participantKey: string;
  visitorEntityId: number | null;
  mapSeen: boolean;
  contentSeen: boolean;
  mapBytes: number;
  contentBytes: number;
}

export interface TownSimSummary {
  gameId: "town";
  seed: number;
  config: {
    residentCount: number;
    wildlifeCount: number;
    domesticCount: number;
  };
  days: number;
  ticksPerDay: number;
  ticks: number;
  tickRate: number;
  sampleEveryTicks: number;
  elapsedMs: number;
  msPerTick: number;
  snapshotMs: number;
  snapshotBytes: number;
  entityTotal: number;
  entitiesByKind: Record<string, number>;
  residents: number;
  animals: TownAnimalCounts;
  animalsMinMax: {
    minTotal: number;
    maxTotal: number;
    minWildlife: number;
    maxWildlife: number;
    minDomestic: number;
    maxDomestic: number;
  };
  forage: TownForageSummary;
  residentTemperament: TownResidentTemperamentSummary;
  /** End-of-run human lifecycle/demography summary. */
  residentLifecycle: TownResidentLifecycleSummary;
  /** End-of-run long-term memory/relationship/skill summary. */
  society: TownSocietySummary;
  /** Final economy accounts/wallets/prices/stocks/crops summary. */
  economy: TownEconomySummary;
  /** Final interiors/housing aggregate summary. */
  interiors: TownInteriorSummary;
  /** Final visitor interaction aggregate summary. */
  interaction: TownInteractionSummary;
  /** Final season/temperature/hazard summary. */
  environment: TownEnvironmentSummary;
  /** Final health/illness/clinic summary. */
  health: TownHealthSummary;
  /** Final security/incident summary. */
  security: TownSecuritySummary;
  /** Needs stats across residents at the end of the final simulated day. */
  needs: TownNeedsStats;
  /** Emotions stats across residents at the end of the final simulated day. */
  emotions: TownEmotionsStats;
  /** Activity histogram aggregated across all days. */
  activityCounts: Record<ActivityCode, number>;
  activitiesSeen: ActivityCode[];
  events: TownEventCounts;
  totalEvents: number;
  /** Final world TownStats (includes animal + human cumulative counters). */
  stats: TownStatsComponent;
  invariants: TownInvariantReport;
  observer: TownSimObserverInfo;
  daysMetrics: TownDayMetrics[];
  tracePath?: string;
  samples?: number;
}

export interface TownSimRunResult {
  summary: TownSimSummary;
  dayMetrics: TownDayMetrics[];
  /** Number of trace sample lines written (0 when recordPath was not set). */
  samples: number;
  tracePath?: string;
}

export interface TownTraceMeta {
  type: "meta";
  version: number;
  gameId: "town";
  seed: number;
  config: {
    residentCount: number;
    wildlifeCount: number;
    domesticCount: number;
  };
  tickRate: number;
  ticksPerDay: number;
  sampleEveryTicks: number;
  recordedAt: number;
  days: number;
  map: Record<string, unknown>;
}

export interface TownTraceSample {
  type: "sample";
  sampleIndex: number;
  tick: number;
  day: number;
  minuteOfDay: number;
  timeOfDay: string;
  phase: TownPhase;
  weekday: number;
  weather: WeatherKind;
  /** Additive season/extreme-weather/health/security trace fields (roadmap 2.4). */
  season: Season;
  year: number;
  dayOfSeason: number;
  temperature: number;
  temperatureBand: string;
  hazard: TownHazardView | null;
  healthAvg: number;
  sickCount: number;
  securityLevel: number;
  activeIncidentKind: string | null;
  environment: TownEnvironmentSummary;
  health: TownHealthSummary;
  security: TownSecuritySummary;
  /** Entity counts by kind (world, resident, visitor and each animal species kind). */
  counts: Record<string, number>;
  animalCounts: TownAnimalCounts;
  activityCounts: Record<ActivityCode, number>;
  brainCounts: { bt: number; ai: number };
  aiDirectives: number;
  needsAvg: TownNeedsAverages;
  emotionsAvg: TownEmotionsAverages;
  entityTotal: number;
  stats: TownStatsComponent;
  forage: TownForageSummary;
  residentTemperamentAvg: Record<ResidentGeneLocus, number>;
  residentLifecycle: TownResidentLifecycleSummary;
  society: TownSocietySummary;
  economy: TownEconomySummary;
  interiors: TownInteriorSummary;
  interaction: TownInteractionSummary;
  msPerTick: number;
  residents: TownResidentSample[];
  /** Animal positions for the observer map (additive; aggregate counts remain in animalCounts). */
  animals: TownAnimalHistorySample[];
}

// ---------------------------------------------------------------------------
// Argument parsing / usage
// ---------------------------------------------------------------------------

function parseIntegerOption(
  flag: string,
  raw: string | undefined,
  min: number,
  max: number,
  expected: string,
): number | string {
  if (raw === undefined || raw.trim() === "") {
    return `Invalid ${flag}: ${raw ?? "(missing)"} (expected ${expected})`;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return `Invalid ${flag}: ${raw} (expected ${expected})`;
  }
  return value;
}

export function parseTownSimArgs(argv: string[]): TownSimCliOptions | string {
  const opts: TownSimCliOptions = {
    days: DEFAULT_TOWN_SIM_DAYS,
    residents: DEFAULT_RESIDENT_COUNT,
    wildlife: DEFAULT_WILDLIFE_COUNT,
    domestic: DEFAULT_DOMESTIC_COUNT,
    seed: DEFAULT_TOWN_SEED,
    sampleEvery: DEFAULT_SAMPLE_EVERY_TICKS,
    quiet: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--quiet") {
      opts.quiet = true;
    } else if (arg === "--days") {
      const parsed = parseIntegerOption(
        "--days",
        argv[++i],
        1,
        MAX_SIM_DAYS,
        `an integer in 1..${MAX_SIM_DAYS}`,
      );
      if (typeof parsed === "string") return parsed;
      opts.days = parsed;
    } else if (arg === "--residents") {
      const parsed = parseIntegerOption(
        "--residents",
        argv[++i],
        1,
        MAX_RESIDENT_COUNT,
        `an integer in 1..${MAX_RESIDENT_COUNT}`,
      );
      if (typeof parsed === "string") return parsed;
      opts.residents = parsed;
    } else if (arg === "--wildlife") {
      const parsed = parseIntegerOption(
        "--wildlife",
        argv[++i],
        0,
        MAX_WILDLIFE_COUNT,
        `an integer in 0..${MAX_WILDLIFE_COUNT}`,
      );
      if (typeof parsed === "string") return parsed;
      opts.wildlife = parsed;
    } else if (arg === "--domestic") {
      const parsed = parseIntegerOption(
        "--domestic",
        argv[++i],
        0,
        MAX_DOMESTIC_COUNT,
        `an integer in 0..${MAX_DOMESTIC_COUNT}`,
      );
      if (typeof parsed === "string") return parsed;
      opts.domestic = parsed;
    } else if (arg === "--seed") {
      const parsed = parseIntegerOption(
        "--seed",
        argv[++i],
        0,
        Number.MAX_SAFE_INTEGER,
        "a non-negative safe integer",
      );
      if (typeof parsed === "string") return parsed;
      opts.seed = parsed;
    } else if (arg === "--sample-every") {
      const parsed = parseIntegerOption(
        "--sample-every",
        argv[++i],
        1,
        Number.MAX_SAFE_INTEGER,
        "a positive integer",
      );
      if (typeof parsed === "string") return parsed;
      opts.sampleEvery = parsed;
    } else if (arg === "--record") {
      const raw = argv[++i];
      if (
        raw === undefined ||
        raw.length === 0 ||
        raw.startsWith("--") ||
        raw.includes("\0")
      ) {
        return `Invalid --record: ${raw ?? "(missing)"}`;
      }
      opts.recordPath = raw;
    } else {
      return `Unknown argument: ${arg}`;
    }
  }
  return opts;
}

export function usage(): string {
  return [
    "Usage: pnpm exec tsx scripts/town-sim.ts [options]",
    "",
    "Headless town simulation lab: runs the real town game + WorldServer for N",
    `simulated days (${TOWN_TICKS_PER_DAY} ticks/day at ${DEFAULT_TOWN_SIM_TICK_RATE} tps) with an isolated`,
    "seed/count configuration and a silent observer that captures events.",
    "",
    "Options:",
    `  --days <1..${MAX_SIM_DAYS}>        Simulated in-game days (default ${DEFAULT_TOWN_SIM_DAYS})`,
    `  --residents <1..${MAX_RESIDENT_COUNT}>   Residents to spawn (default ${DEFAULT_RESIDENT_COUNT})`,
    `  --wildlife <0..${MAX_WILDLIFE_COUNT}>    Wild animals to spawn (default ${DEFAULT_WILDLIFE_COUNT})`,
    `  --domestic <0..${MAX_DOMESTIC_COUNT}>    Domestic animals to spawn (default ${DEFAULT_DOMESTIC_COUNT})`,
    `  --seed <int>           Non-negative integer seed (default ${DEFAULT_TOWN_SEED})`,
    `  --sample-every <n>     Sample/metrics interval in ticks (default ${DEFAULT_SAMPLE_EVERY_TICKS})`,
    "  --record <path>        Write a JSONL trace (meta + samples) to path",
    "  --quiet                Suppress per-day lines (final summary still printed)",
    "  --json                 Print one JSON summary object to stdout (no progress lines)",
    "  --help, -h             Show this help",
    "",
    "Examples:",
    "  pnpm exec tsx scripts/town-sim.ts --days 3",
    "  pnpm exec tsx scripts/town-sim.ts --days 3 --json",
    "  pnpm exec tsx scripts/town-sim.ts --days 5 --record /tmp/town-trace.jsonl",
    "  pnpm exec tsx scripts/town-sim.ts --days 1 --residents 12 --wildlife 10 --domestic 8",
    "",
    "Exit codes: 0 success, 2 invalid arguments, 1 runtime error.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key]!;
  return out;
}

function emptyNeeds(): TownNeedsAverages {
  return { hunger: 0, thirst: 0, energy: 0, social: 0, hygiene: 0 };
}

function emptyEmotions(): TownEmotionsAverages {
  return { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
}

function emptyActivityCounts(): Record<ActivityCode, number> {
  const out = {} as Record<ActivityCode, number>;
  for (const code of ACTIVITY_CODES) out[code] = 0;
  return out;
}

function emptyEventCounts(): TownEventCounts {
  const out: TownEventCounts = {};
  for (const key of [
    "chat",
    "town-day",
    "town-phase",
    "town-weather",
    "town-season",
    "town-hazard",
    ...BASE_TOWN_EVENT_KINDS.map((kind) => `town-event.${kind}`),
  ]) {
    out[key] = 0;
  }
  return out;
}

function formatTimeOfDay(minuteOfDay: number): string {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function emptyPhenotypeAverages(): PhenotypeAverages {
  const out = {} as PhenotypeAverages;
  for (const locus of ANIMAL_GENE_LOCI) out[locus] = 0;
  return out;
}

function emptyPhenotypeStats(): PhenotypeStats {
  const out = {} as PhenotypeStats;
  for (const locus of ANIMAL_GENE_LOCI) out[locus] = { avg: 0, min: 0, max: 0 };
  return out;
}

function clonePhenotypeStats(stats: PhenotypeStats): PhenotypeStats {
  const out = {} as PhenotypeStats;
  for (const locus of ANIMAL_GENE_LOCI) out[locus] = { ...stats[locus] };
  return out;
}

function cloneAnimalCounts(counts: TownAnimalCounts): TownAnimalCounts {
  const ageBySpecies: Record<string, TownAnimalAgeClasses> = {};
  for (const [species, ages] of Object.entries(counts.ageClassesBySpecies)) {
    ageBySpecies[species] = { ...ages };
  }
  const bySpecies: Record<string, PhenotypeAverages> = {};
  for (const [species, values] of Object.entries(counts.phenotypes.bySpecies)) {
    bySpecies[species] = { ...values };
  }
  return {
    total: counts.total,
    wildlife: counts.wildlife,
    domestic: counts.domestic,
    wildBySpecies: { ...counts.wildBySpecies },
    domesticBySpecies: { ...counts.domesticBySpecies },
    ageClasses: { ...counts.ageClasses },
    ageClassesBySpecies: ageBySpecies,
    generations: {
      ...counts.generations,
      counts: { ...counts.generations.counts },
    },
    phenotypes: {
      overall: clonePhenotypeStats(counts.phenotypes.overall),
      wild: clonePhenotypeStats(counts.phenotypes.wild),
      domestic: clonePhenotypeStats(counts.phenotypes.domestic),
      bySpecies,
    },
  };
}

function cloneForageSummary(summary: TownForageSummary): TownForageSummary {
  const pools = {} as Record<ForageBiome, { biomass: number; capacity: number }>;
  for (const biome of FORAGE_BIOMES) {
    const pool = summary.pools[biome] ?? { biomass: 0, capacity: 0 };
    pools[biome] = { biomass: pool.biomass, capacity: pool.capacity };
  }
  return {
    totalBiomass: summary.totalBiomass,
    totalCapacity: summary.totalCapacity,
    pools,
    ecology: summary.ecology ? { ...summary.ecology } : null,
  };
}

function cloneTemperamentSummary(
  summary: TownResidentTemperamentSummary,
): TownResidentTemperamentSummary {
  return {
    avg: { ...summary.avg },
    min: { ...summary.min },
    max: { ...summary.max },
  };
}

function cloneResidentLifecycle(
  summary: TownResidentLifecycleSummary,
): TownResidentLifecycleSummary {
  return {
    population: summary.population,
    ageGroups: { ...summary.ageGroups },
    sex: { ...summary.sex },
    generations: { ...summary.generations, counts: { ...summary.generations.counts } },
    households: summary.households,
    couples: summary.couples,
    pregnancies: summary.pregnancies,
    occupations: { ...summary.occupations },
    targetOccupations: { ...summary.targetOccupations },
    missingWorkerRoles: [...summary.missingWorkerRoles],
  };
}

function cloneSocietySummary(summary: TownSocietySummary): TownSocietySummary {
  return {
    memories: { ...summary.memories, kinds: { ...summary.memories.kinds } },
    relationships: { ...summary.relationships },
    skills: {
      ...summary.skills,
      avgBySkill: { ...summary.skills.avgBySkill },
      topSkills: summary.skills.topSkills.map((row) => ({ ...row })),
    },
    stats: { ...summary.stats },
  };
}

function emptySkillAverages(): Record<SkillId, number> {
  const out = {} as Record<SkillId, number>;
  for (const id of SKILL_IDS) out[id] = 0;
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMemoryComponent(memory: ResidentMemoryComponent | undefined): boolean {
  if (memory === undefined) return false;
  if (!Array.isArray(memory.memories)) return false;
  if (!Number.isInteger(memory.lastDecayDay) || memory.lastDecayDay < 0) return false;
  for (const entry of memory.memories) {
    if (!isPlainRecord(entry)) return false;
    if (!Number.isInteger(entry.tick) || (entry.tick as number) < 0) return false;
    if (typeof entry.kind !== "string" || !(MEMORY_KINDS as readonly string[]).includes(entry.kind)) {
      return false;
    }
    if (!Number.isInteger(entry.importance) || (entry.importance as number) < 1 || (entry.importance as number) > 100) {
      return false;
    }
    if (!Number.isInteger(entry.valence) || (entry.valence as number) < -100 || (entry.valence as number) > 100) {
      return false;
    }
    if (entry.placeId !== undefined && (typeof entry.placeId !== "string" || entry.placeId.length === 0)) {
      return false;
    }
    if (entry.residentIds !== undefined) {
      if (!Array.isArray(entry.residentIds)) return false;
      for (const id of entry.residentIds) if (typeof id !== "string" || id.length === 0) return false;
    }
    if (entry.summary !== undefined && (typeof entry.summary !== "string" || entry.summary.length > 80)) {
      return false;
    }
  }
  return true;
}

function isValidRelationshipsComponent(rel: ResidentRelationshipsComponent | undefined): boolean {
  if (rel === undefined) return false;
  if (!Array.isArray(rel.edges)) return false;
  if (!Number.isInteger(rel.lastDecayDay) || rel.lastDecayDay < 0) return false;
  const seen = new Set<string>();
  for (const edge of rel.edges) {
    if (!isPlainRecord(edge)) return false;
    if (typeof edge.id !== "string" || edge.id.length === 0) return false;
    if (seen.has(edge.id)) return false;
    seen.add(edge.id);
    for (const key of ["familiarity", "trust", "affection", "conflict"] as const) {
      const value = edge[key];
      if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 100) return false;
    }
    if (!Number.isInteger(edge.lastContactDay) || (edge.lastContactDay as number) < 0) return false;
  }
  return true;
}

function isValidSkillsComponent(skills: ResidentSkillsComponent | undefined): boolean {
  if (skills === undefined) return false;
  if (!isPlainRecord(skills.levels) || !isPlainRecord(skills.progress)) return false;
  const validIds = SKILL_IDS as readonly string[];
  for (const key of Object.keys(skills.levels)) {
    if (!validIds.includes(key)) return false;
    const value = skills.levels[key as SkillId];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 100)) return false;
  }
  for (const key of Object.keys(skills.progress)) {
    if (!validIds.includes(key)) return false;
    const value = skills.progress[key as SkillId];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 99)) return false;
  }
  return true;
}

function emptyTemperamentSummary(): TownResidentTemperamentSummary {
  const avg = {} as Record<ResidentGeneLocus, number>;
  const min = {} as Record<ResidentGeneLocus, number>;
  const max = {} as Record<ResidentGeneLocus, number>;
  for (const locus of RESIDENT_GENE_LOCI) {
    avg[locus] = 0;
    min[locus] = 0;
    max[locus] = 0;
  }
  return { avg, min, max };
}

function summarizeForageEcology(eco: TownEcologyComponent | undefined): TownEcologySummary | null {
  if (eco === undefined) return null;
  const s = summarizeEcology(eco);
  let soil = 0;
  let litter = 0;
  let fungi = 0;
  for (let i = 0; i < eco.soilNutrients.length; i += 1) soil += eco.soilNutrients[i] ?? 0;
  for (let i = 0; i < eco.litter.length; i += 1) litter += eco.litter[i] ?? 0;
  for (let i = 0; i < eco.fungi.length; i += 1) fungi += eco.fungi[i] ?? 0;
  const valid =
    Array.isArray(eco.soilWater) && eco.soilWater.length === 4096 &&
    Array.isArray(eco.soilNutrients) && eco.soilNutrients.length === 4096 &&
    Array.isArray(eco.litter) && eco.litter.length === 4096 &&
    Array.isArray(eco.fungi) && eco.fungi.length === 4096 &&
    Array.isArray(eco.depth) && eco.depth.length === 4096 &&
    Array.isArray(eco.plantBiomass) && eco.plantBiomass.length === 128 * 128 &&
    [eco.soilWater, eco.soilNutrients, eco.litter, eco.fungi].every((arr) =>
      arr.every((v) => Number.isFinite(v) && v >= -1e-6 && v <= 100 + 1e-6),
    ) &&
    eco.plantBiomass.every((v) => Number.isFinite(v) && v >= -1e-6);
  return {
    ...s,
    nutrientTotal: roundTo(soil + litter + fungi + s.plantBiomass * 0.4, 3),
    valid,
  };
}

function summarizeForage(
  forage: TownForageComponent | undefined,
  eco?: TownEcologyComponent,
): TownForageSummary {
  const pools = {} as Record<ForageBiome, { biomass: number; capacity: number }>;
  let totalBiomass = 0;
  let totalCapacity = 0;
  for (const biome of FORAGE_BIOMES) {
    const raw = forage?.biomes?.[biome];
    const biomass = raw !== undefined && Number.isFinite(raw.biomass) ? roundTo(raw.biomass, 3) : 0;
    const capacity = raw !== undefined && Number.isFinite(raw.capacity) ? roundTo(raw.capacity, 3) : 0;
    pools[biome] = { biomass, capacity };
    totalBiomass += biomass;
    totalCapacity += capacity;
  }
  return {
    totalBiomass: roundTo(totalBiomass, 3),
    totalCapacity: roundTo(totalCapacity, 3),
    pools,
    ecology: summarizeForageEcology(eco),
  };
}

function isValidGenomeComponent(genome: AnimalGenomeComponent | undefined): boolean {
  if (genome === undefined) return false;
  if (!Number.isInteger(genome.generation) || genome.generation < 0) return false;
  if (!Number.isInteger(genome.birthTick) || genome.birthTick < 0) return false;
  if (typeof genome.lineageId !== "string" || genome.lineageId.length === 0) return false;
  for (const locus of ANIMAL_GENE_LOCI) {
    const pair = genome.loci?.[locus];
    if (!Array.isArray(pair) || pair.length !== 2) return false;
    for (const allele of pair) {
      if (!Number.isInteger(allele) || allele < 0 || allele > 1000) return false;
    }
  }
  return true;
}

function isValidLifecycleComponent(life: AnimalLifecycleComponent | undefined): boolean {
  if (life === undefined) return false;
  if (life.sex !== "male" && life.sex !== "female") return false;
  if (!Number.isFinite(life.satiety) || life.satiety < 0 || life.satiety > 100) return false;
  if (!Number.isInteger(life.ageTicks) || life.ageTicks < 0) return false;
  if (!Number.isInteger(life.maturityTicks) || life.maturityTicks <= 0) return false;
  if (!Number.isInteger(life.lifespanTicks) || life.lifespanTicks <= 0) return false;
  if (!Number.isInteger(life.reproductionCooldownUntilTick) || life.reproductionCooldownUntilTick < 0) return false;
  if (!Number.isInteger(life.starveTicks) || life.starveTicks < 0) return false;
  if (life.pregnancy !== null) {
    const p = life.pregnancy;
    if (!Number.isInteger(p.dueTick) || !Number.isInteger(p.conceivedTick)) return false;
    if (!Number.isInteger(p.litterSize) || p.litterSize < 1 || p.litterSize > 8) return false;
    if (!Number.isInteger(p.sireGeneration) || p.sireGeneration < 0) return false;
    for (const locus of ANIMAL_GENE_LOCI) {
      const pair = p.sireLoci?.[locus];
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      for (const allele of pair) {
        if (!Number.isInteger(allele) || allele < 0 || allele > 1000) return false;
      }
    }
  }
  return true;
}

function isValidResidentLifecycle(
  lifecycle: ResidentLifecycleComponent | undefined,
  family: ResidentFamilyComponent | undefined,
): boolean {
  if (lifecycle === undefined || family === undefined) return false;
  if (lifecycle.sex !== "male" && lifecycle.sex !== "female") return false;
  if (!Number.isInteger(lifecycle.ageTicks) || lifecycle.ageTicks < 0) return false;
  if (!Number.isInteger(lifecycle.lifespanTicks) || lifecycle.lifespanTicks <= 0) return false;
  if (!["child", "teen", "adult", "elder"].includes(lifecycle.lifeStage)) return false;
  if (!Number.isInteger(lifecycle.reproductionCooldownUntilTick) || lifecycle.reproductionCooldownUntilTick < 0) return false;
  if (lifecycle.pregnancy !== null) {
    const p = lifecycle.pregnancy;
    if (!Number.isInteger(p.dueTick) || !Number.isInteger(p.conceivedTick)) return false;
    if (typeof p.fatherId !== "string" || p.fatherId.length === 0) return false;
    if (typeof p.fatherName !== "string" || p.fatherName.length === 0) return false;
    if (!Number.isInteger(p.litterSize) || p.litterSize < 1 || p.litterSize > 2) return false;
    if (p.fatherGenome === undefined || p.fatherGenome === null) return false;
    for (const locus of RESIDENT_GENE_LOCI) {
      const pair = p.fatherGenome.loci?.[locus];
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      for (const allele of pair) {
        if (!Number.isInteger(allele) || allele < 0 || allele > 1000) return false;
      }
    }
  }
  if (family.spouseId !== null && typeof family.spouseId !== "string") return false;
  if (family.marriageTick !== null && (!Number.isInteger(family.marriageTick) || family.marriageTick < 0)) return false;
  if (typeof family.widowed !== "boolean") return false;
  if (family.courtshipPartnerId !== null && typeof family.courtshipPartnerId !== "string") return false;
  if (family.courtshipStartTick !== null && (!Number.isInteger(family.courtshipStartTick) || family.courtshipStartTick < 0)) return false;
  if (!Array.isArray(family.parentIds) || !Array.isArray(family.childrenIds)) return false;
  if (typeof family.homeId !== "string" || family.homeId.length === 0) return false;
  return true;
}

function needsStatsFrom(
  sums: TownNeedsAverages,
  count: number,
  min: TownNeedsAverages | null,
  max: TownNeedsAverages | null,
): TownNeedsStats {
  const avg = emptyNeeds();
  if (count > 0) {
    for (const key of NEED_KEYS) avg[key] = roundTo(sums[key] / count, 2);
  }
  return {
    avg,
    min: min !== null ? { ...min } : emptyNeeds(),
    max: max !== null ? { ...max } : emptyNeeds(),
  };
}

function emotionsStatsFrom(
  sums: TownEmotionsAverages,
  count: number,
  min: TownEmotionsAverages | null,
  max: TownEmotionsAverages | null,
): TownEmotionsStats {
  const avg = emptyEmotions();
  if (count > 0) {
    for (const key of EMOTION_KEYS) avg[key] = roundTo(sums[key] / count, 2);
  }
  return {
    avg,
    min: min !== null ? { ...min } : emptyEmotions(),
    max: max !== null ? { ...max } : emptyEmotions(),
  };
}

// ---------------------------------------------------------------------------
// Observation and trace builders
// ---------------------------------------------------------------------------

interface SimExpectations {
  initialResidents: number;
  residentCap: number;
  wildlife: number;
  domestic: number;
  baseSpecies: Record<string, number>;
  speciesCaps: Record<string, number>;
  animalCap: number;
}

interface InvariantCounters {
  samples: number;
  missingTransforms: number;
  outOfBounds: number;
  unwalkableResidents: number;
  unwalkableAnimals: number;
  invalidNeeds: number;
  residentCountMismatch: number;
  speciesOverBase: number;
  animalCountOverBase: number;
  invalidGenomes: number;
  invalidLifecycles: number;
  invalidForage: number;
  invalidEcology: number;
  residentCountOverCap: number;
  invalidResidentLifecycles: number;
  invalidMemory: number;
  memoryOverCapacity: number;
  invalidRelationships: number;
  relationshipOverCapacity: number;
  relationshipsWithDeadEdges: number;
  invalidSkills: number;
  invalidEconomy: number;
  invalidCrops: number;
  invalidInteriors: number;
  homeOverCapacity: number;
  visitorsIndoorInvalid: number;
  invalidInteraction: number;
  invalidHazards: number;
  invalidHealth: number;
  invalidSecurity: number;
}

interface Observation {
  tick: number;
  clock: TownClockComponent;
  weather: WeatherKind;
  activityCounts: Record<ActivityCode, number>;
  brainCounts: { bt: number; ai: number };
  aiDirectives: number;
  residentsCount: number;
  needsSums: TownNeedsAverages;
  needsMin: TownNeedsAverages | null;
  needsMax: TownNeedsAverages | null;
  emotionSums: TownEmotionsAverages;
  emotionMin: TownEmotionsAverages | null;
  emotionMax: TownEmotionsAverages | null;
  residents: TownResidentSample[];
  animals: TownAnimalCounts;
  animalPositions: TownAnimalHistorySample[];
  forage: TownForageSummary;
  residentTemperament: TownResidentTemperamentSummary;
  residentLifecycle: TownResidentLifecycleSummary;
  society: TownSocietySummary;
  economy: TownEconomySummary;
  interiors: TownInteriorSummary;
  interaction: TownInteractionSummary;
  environment: TownEnvironmentSummary;
  health: TownHealthSummary;
  security: TownSecuritySummary;
  countsByKind: Record<string, number>;
  entityTotal: number;
  stats: TownStatsComponent;
  aiStats: TownAIStatsComponent;
  timeOfDay: string;
}

function currentStats(world: World, worldEid: number): TownStatsComponent {
  return (
    world.getComponent(worldEid, TownStats) ?? {
      residents: 0,
      wildlife: 0,
      domestic: 0,
      hunts: 0,
      socialEncounters: 0,
      meals: 0,
      births: 0,
      naturalDeaths: 0,
      starvationDeaths: 0,
      oldAgeDeaths: 0,
      maxGeneration: 0,
      residentBirths: 0,
      residentDeaths: 0,
      residentOldAgeDeaths: 0,
      marriages: 0,
      residentMaxGeneration: 0,
      memoriesRecorded: 0,
      memoriesForgotten: 0,
      friendshipsFormed: 0,
      conflicts: 0,
      skillLevelUps: 0,
      relationshipEdgesFormed: 0,
      relationshipEdgesPruned: 0,
      moneySupply: 0,
      wagesPaid: 0,
      taxesCollected: 0,
      subsidiesPaid: 0,
      reliefSpent: 0,
      purchases: 0,
      retailSpent: 0,
      mealsHome: 0,
      mealsPurchased: 0,
      mealsRelief: 0,
      cropsHarvested: 0,
      goodsProduced: 0,
      goodsConsumed: 0,
      tradeImports: 0,
      tradeExports: 0,
      interiorVisits: 0,
      homeUpgrades: 0,
      furnitureBought: 0,
      homeCleanings: 0,
      homeRepairs: 0,
      visitorTalks: 0,
      visitorTrades: 0,
      visitorGifts: 0,
      visitorQuestsAccepted: 0,
      visitorQuestsCompleted: 0,
      visitorCoinsSpent: 0,
      visitorCoinsEarned: 0,
      hazards: 0,
      hazardDays: 0,
      illnesses: 0,
      recoveries: 0,
      illnessDeaths: 0,
      clinicVisits: 0,
      incidents: 0,
      incidentsResolved: 0,
      incidentsPrevented: 0,
      patrols: 0,
    }
  );
}

function defaultAiStats(): TownAIStatsComponent {
  return {
    enabled: false,
    paused: false,
    model: "",
    assigned: 0,
    requests: 0,
    totalRequests: 0,
    ok: 0,
    invalid: 0,
    errors: 0,
    fallbacks: 0,
    skipped: 0,
    rateLimited: 0,
    planSteps: 0,
    planCompletions: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    avgLatencyMs: 0,
    circuitState: "closed",
    consecutiveFailures: 0,
  };
}

function emptyWalletSummary(): TownWalletSummary {
  return { total: 0, avg: 0, median: 0, min: 0, max: 0, zero: 0 };
}

function emptyCropSummary(): TownCropSummary {
  return {
    plots: 0,
    growing: 0,
    ripe: 0,
    fallow: 0,
    byCrop: { wheat: 0, vegetables: 0 },
    avgGrowth: 0,
    avgHealth: 0,
  };
}

function emptyEconomySummary(): TownEconomySummary {
  const prices = {} as Record<GoodId, number>;
  const stocks = {} as Record<GoodId, number>;
  for (const good of GOOD_IDS) {
    prices[good] = GOOD_DEFS[good].basePrice;
    stocks[good] = 0;
  }
  return {
    moneySupply: 0,
    totalMoney: 0,
    initialMoney: 0,
    conserved: true,
    accounts: { residents: 0, visitors: 0, market: 0, workplaces: 0, treasury: 0, external: 0 },
    wallets: emptyWalletSummary(),
    prices,
    priceIndex: 1,
    stocks,
    householdsFood: 0,
    crops: emptyCropSummary(),
  };
}

function cloneEconomySummary(summary: TownEconomySummary): TownEconomySummary {
  return {
    moneySupply: summary.moneySupply,
    totalMoney: summary.totalMoney,
    initialMoney: summary.initialMoney,
    conserved: summary.conserved,
    accounts: { ...summary.accounts },
    wallets: { ...summary.wallets },
    prices: { ...summary.prices },
    priceIndex: summary.priceIndex,
    stocks: { ...summary.stocks },
    householdsFood: summary.householdsFood,
    crops: {
      ...summary.crops,
      byCrop: { ...summary.crops.byCrop },
    },
  };
}

function buildEconomySummary(
  world: World,
  worldEid: number,
  map: TownMap,
  stats: TownStatsComponent,
  invariants: InvariantCounters,
): TownEconomySummary {
  const summary = emptyEconomySummary();
  const economy = world.getComponent(worldEid, TownEconomy);
  const crops = world.getComponent(worldEid, TownCrops);
  const wallets: number[] = [];
  for (const eid of world.query(ResidentInfo)) {
    const econ = world.getComponent(eid, ResidentEconomy);
    if (econ === undefined) {
      invariants.invalidEconomy += 1;
      continue;
    }
    if (
      !Number.isFinite(econ.wallet) ||
      !Number.isInteger(econ.wallet) ||
      econ.wallet < 0 ||
      !Number.isFinite(econ.workTicksToday) ||
      econ.workTicksToday < 0 ||
      !Number.isFinite(econ.totalEarned) ||
      !Number.isFinite(econ.totalSpent)
    ) {
      invariants.invalidEconomy += 1;
    }
    wallets.push(Math.max(0, Math.trunc(econ.wallet)));
  }
  wallets.sort((a, b) => a - b);
  const walletTotal = wallets.reduce((sum, value) => sum + value, 0);
  const count = wallets.length;
  summary.wallets = {
    total: walletTotal,
    avg: count > 0 ? roundTo(walletTotal / count, 2) : 0,
    median:
      count > 0
        ? count % 2 === 1
          ? wallets[Math.floor(count / 2)]!
          : roundTo((wallets[count / 2 - 1]! + wallets[count / 2]!) / 2, 2)
        : 0,
    min: count > 0 ? wallets[0]! : 0,
    max: count > 0 ? wallets[count - 1]! : 0,
    zero: wallets.filter((value) => value === 0).length,
  };
  if (economy === undefined) {
    invariants.invalidEconomy += 1;
    summary.moneySupply = stats.moneySupply ?? 0;
    return summary;
  }
  const audit = auditTownMoney(world);
  if (audit === null) {
    invariants.invalidEconomy += 1;
  } else {
    summary.moneySupply = audit.townMoney;
    summary.totalMoney = audit.total;
    summary.initialMoney = audit.initialMoney;
    summary.conserved = audit.conserved;
    summary.accounts = {
      residents: audit.residents,
      visitors: audit.visitors,
      market: audit.market,
      workplaces: audit.workplaces,
      treasury: audit.treasury,
      external: audit.external,
    };
    if (!audit.conserved) invariants.invalidEconomy += 1;
    if (audit.residents !== walletTotal) invariants.invalidEconomy += 1;
    if (stats.moneySupply !== audit.townMoney) invariants.invalidEconomy += 1;
    if (!Number.isInteger(audit.treasury) || audit.treasury < 0) invariants.invalidEconomy += 1;
    if (!Number.isInteger(audit.market) || audit.market < 0) invariants.invalidEconomy += 1;
    if (!Number.isFinite(audit.external)) invariants.invalidEconomy += 1;
    for (const id of Object.keys(economy.workplaces)) {
      const wp = economy.workplaces[id]!;
      if (!Number.isInteger(wp.cash) || wp.cash < 0) invariants.invalidEconomy += 1;
    }
  }
  let priceRatioSum = 0;
  for (const good of GOOD_IDS) {
    const price = economy.prices[good];
    const def = GOOD_DEFS[good];
    if (!Number.isFinite(price) || !Number.isInteger(price)) {
      invariants.invalidEconomy += 1;
      summary.prices[good] = def.basePrice;
    } else {
      const bounds = priceBounds(good);
      if (price < bounds.min || price > bounds.max) invariants.invalidEconomy += 1;
      summary.prices[good] = price;
      priceRatioSum += price / def.basePrice;
    }
    let total = economy.market.stock[good] ?? 0;
    for (const id of Object.keys(economy.workplaces)) {
      total += economy.workplaces[id]!.stock[good] ?? 0;
    }
    for (const id of Object.keys(economy.households)) {
      const qty = economy.households[id]!.stock[good] ?? 0;
      if (!Number.isFinite(qty) || qty < 0) invariants.invalidEconomy += 1;
      if (GOOD_DEFS[good].food) summary.householdsFood += qty;
    }
    if (!Number.isFinite(total) || total < 0) {
      invariants.invalidEconomy += 1;
      summary.stocks[good] = 0;
    } else {
      summary.stocks[good] = total;
    }
  }
  for (const id of Object.keys(economy.workplaces)) {
    const stock = economy.workplaces[id]!.stock;
    for (const good of GOOD_IDS) {
      const qty = stock[good] ?? 0;
      if (!Number.isFinite(qty) || qty < 0) invariants.invalidEconomy += 1;
    }
  }
  for (const good of GOOD_IDS) {
    const qty = economy.market.stock[good] ?? 0;
    if (!Number.isFinite(qty) || qty < 0) invariants.invalidEconomy += 1;
  }
  summary.priceIndex = GOOD_IDS.length > 0 ? roundTo(priceRatioSum / GOOD_IDS.length, 4) : 1;

  if (crops === undefined) {
    invariants.invalidCrops += 1;
  } else {
    const seenIds = new Set<number>();
    let growthSum = 0;
    let healthSum = 0;
    for (const plot of crops.plots) {
      summary.crops.plots += 1;
      if (
        !Number.isInteger(plot.id) ||
        seenIds.has(plot.id) ||
        !Number.isFinite(plot.x) ||
        !Number.isFinite(plot.y) ||
        plot.x < 0 ||
        plot.y < 0 ||
        plot.x >= map.width ||
        plot.y >= map.height ||
        map.tiles[plot.y * map.width + plot.x] !== TILE_FARMLAND
      ) {
        invariants.invalidCrops += 1;
      }
      seenIds.add(plot.id);
      if (
        !Number.isFinite(plot.growth) ||
        plot.growth < 0 ||
        plot.growth > 100 ||
        !Number.isFinite(plot.health) ||
        plot.health < 0 ||
        plot.health > 100
      ) {
        invariants.invalidCrops += 1;
      }
      const validCrop =
        plot.crop === null || (CROP_KINDS as readonly string[]).includes(plot.crop);
      if (!validCrop) invariants.invalidCrops += 1;
      if (plot.stage === "fallow") {
        summary.crops.fallow += 1;
        if (plot.crop !== null || plot.growth !== 0) invariants.invalidCrops += 1;
      } else if (plot.stage === "ripe") {
        summary.crops.ripe += 1;
        if (plot.crop === null || plot.growth < 100) invariants.invalidCrops += 1;
      } else if (plot.stage === "growing") {
        summary.crops.growing += 1;
        if (plot.crop === null || plot.growth >= 100) invariants.invalidCrops += 1;
      } else {
        invariants.invalidCrops += 1;
      }
      if (plot.crop !== null) {
        summary.crops.byCrop[plot.crop] += 1;
      }
      growthSum += Number.isFinite(plot.growth) ? plot.growth : 0;
      healthSum += Number.isFinite(plot.health) ? plot.health : 0;
    }
    if (summary.crops.plots === 0) invariants.invalidCrops += 1;
    summary.crops.avgGrowth =
      summary.crops.plots > 0 ? roundTo(growthSum / summary.crops.plots, 2) : 0;
    summary.crops.avgHealth =
      summary.crops.plots > 0 ? roundTo(healthSum / summary.crops.plots, 2) : 0;
  }
  return summary;
}

function emptyInteriorSummary(): TownInteriorSummary {
  return {
    buildings: 0,
    homes: 0,
    publicBuildings: 0,
    residentsIndoor: 0,
    visitorsIndoor: 0,
    residentsAtHome: 0,
    residentsInPublic: 0,
    visitorsAtHome: 0,
    visitorsInPublic: 0,
    occupiedHomes: 0,
    overcrowdedHomes: 0,
    avgTier: 0,
    tiers: { "1": 0, "2": 0, "3": 0 },
    avgHomeComfort: 0,
    avgHomeCleanliness: 0,
    avgHomeCondition: 0,
    avgPublicComfort: 0,
    avgPublicCleanliness: 0,
    avgPublicCondition: 0,
    furniture: { beds: 0, tables: 0, decor: 0 },
    serviceUsage: {
      tavernSeats: 0,
      tavernSeatCapacity: 0,
      clinicBeds: 0,
      clinicBedCapacity: 0,
      schoolDesks: 0,
      schoolDeskCapacity: 0,
      shopCounters: 0,
      shopCounterCapacity: 0,
    },
  };
}

function cloneInteriorSummary(summary: TownInteriorSummary): TownInteriorSummary {
  return {
    ...summary,
    tiers: { ...summary.tiers },
    furniture: { ...summary.furniture },
    serviceUsage: { ...summary.serviceUsage },
  };
}

function buildInteriorSummary(
  world: World,
  map: TownMap,
  worldEid: number,
  invariants: InvariantCounters,
): TownInteriorSummary {
  const component = world.getComponent(worldEid, TownInteriors);
  if (component === undefined || typeof component !== "object" || component.buildings === null) {
    invariants.invalidInteriors += 1;
    return emptyInteriorSummary();
  }
  const finiteRange = (value: unknown, min: number, max: number): boolean =>
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max;
  const interiorDefs = allHomeInteriorDefs(world);
  for (const def of interiorDefs) {
    const state = component.buildings[def.id];
    if (state === undefined || typeof state !== "object" || state === null) {
      invariants.invalidInteriors += 1;
      continue;
    }
    if (
      !finiteRange(state.cleanliness, 0, 100) ||
      !finiteRange(state.condition, 0, 100) ||
      !finiteRange(state.comfort, 0, 100)
    ) {
      invariants.invalidInteriors += 1;
    }
    if (def.type === "home") {
      if (!finiteRange(state.tier, 1, 3)) invariants.invalidInteriors += 1;
      const furniture = state.furniture;
      if (
        furniture === undefined ||
        !finiteRange(furniture.beds, 0, 8) ||
        !finiteRange(furniture.tables, 0, 2) ||
        !finiteRange(furniture.decor, 0, 4)
      ) {
        invariants.invalidInteriors += 1;
      }
    } else if (state.tier !== 0) {
      invariants.invalidInteriors += 1;
    }
    for (const key of ["lastUpgradeDay", "lastCleanDay", "lastRepairDay"] as const) {
      const value = state[key];
      if (value !== undefined && !finiteRange(value, 1, 1_000_000)) {
        invariants.invalidInteriors += 1;
      }
    }
  }
  for (const homeDef of interiorDefs) {
    if (homeDef.type !== "home") continue;
    const homeId = homeDef.id;
    const state = component.buildings[homeId];
    if (state === undefined) continue;
    const tier = finiteRange(state.tier, 1, 3) ? (state.tier as number) : 1;
    let occupancy = 0;
    for (const eid of world.query(ResidentInfo)) {
      if (world.getComponent(eid, ResidentInfo)?.homeId === homeId) occupancy += 1;
    }
    if (occupancy > homeTierCapacity(tier)) invariants.homeOverCapacity += 1;
  }
  for (const eid of world.query(VisitorIndoor)) {
    const indoor = world.getComponent(eid, VisitorIndoor);
    const transform = world.getTransform(eid);
    const def = indoor !== undefined ? interiorDefForWorld(world, indoor.buildingId) : undefined;
    const place = indoor !== undefined ? map.buildings.find((b) => b.id === indoor.buildingId) : undefined;
    let valid =
      indoor !== undefined &&
      typeof indoor.buildingId === "string" &&
      finiteRange(indoor.enteredTick, 0, Number.MAX_SAFE_INTEGER) &&
      def !== undefined &&
      place !== undefined &&
      transform !== undefined &&
      Number.isFinite(transform.x) &&
      Number.isFinite(transform.y) &&
      Math.abs(transform.x - (place.door.x + 0.5)) < 0.01 &&
      Math.abs(transform.y - (place.door.y + 0.5)) < 0.01 &&
      isWalkableTile(map, Math.floor(transform.x), Math.floor(transform.y));
    if (!valid) invariants.visitorsIndoorInvalid += 1;
  }
  const summary = summarizeTownInteriors(world);
  if (summary === null) {
    invariants.invalidInteriors += 1;
    return emptyInteriorSummary();
  }
  return summary;
}

function buildInteractionSummary(
  world: World,
  invariants: InvariantCounters,
): TownInteractionSummary {
  const isInt = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
  for (const eid of world.query(VisitorInfo)) {
    const profile = world.getComponent(eid, VisitorProfile);
    if (profile === undefined) {
      invariants.invalidInteraction += 1;
    } else {
      if (!isInt(profile.wallet) || profile.wallet < 0) invariants.invalidInteraction += 1;
      if (!isInt(profile.standing) || profile.standing < 0 || profile.standing > 100) {
        invariants.invalidInteraction += 1;
      }
      if (
        !isInt(profile.totalEarned) ||
        profile.totalEarned < 0 ||
        !isInt(profile.totalSpent) ||
        profile.totalSpent < 0 ||
        !isInt(profile.talks) ||
        profile.talks < 0 ||
        !isInt(profile.trades) ||
        profile.trades < 0 ||
        !isInt(profile.gifts) ||
        profile.gifts < 0 ||
        !isInt(profile.questsCompleted) ||
        profile.questsCompleted < 0
      ) {
        invariants.invalidInteraction += 1;
      }
      const inventory = profile.inventory;
      if (
        typeof inventory !== "object" ||
        inventory === null ||
        Array.isArray(inventory)
      ) {
        invariants.invalidInteraction += 1;
      } else {
        let units = 0;
        for (const key of Object.keys(inventory)) {
          if (!(GOOD_IDS as readonly string[]).includes(key)) {
            invariants.invalidInteraction += 1;
            continue;
          }
          const qty = (inventory as Record<string, unknown>)[key];
          if (!isInt(qty) || qty <= 0 || qty > 9) {
            invariants.invalidInteraction += 1;
          } else {
            units += qty;
          }
        }
        if (units > 24) invariants.invalidInteraction += 1;
      }
    }
    const quests = world.getComponent(eid, VisitorQuests);
    if (quests === undefined) {
      invariants.invalidInteraction += 1;
    } else {
      if (
        !Array.isArray(quests.offers) ||
        !Array.isArray(quests.active) ||
        quests.offers.length > 3 ||
        quests.active.length > 3 ||
        !isInt(quests.completedCount) ||
        quests.completedCount < 0 ||
        !isInt(quests.offersDay) ||
        quests.offersDay < 0
      ) {
        invariants.invalidInteraction += 1;
      } else {
        const activeIds = new Set<string>();
        for (const quest of quests.active) {
          if (
            typeof quest.id !== "string" ||
            quest.id.length === 0 ||
            activeIds.has(quest.id) ||
            !isInt(quest.progress) ||
            !isInt(quest.target) ||
            quest.target < 1 ||
            quest.progress < 0 ||
            quest.progress > quest.target ||
            !Array.isArray(quest.progressIds) ||
            !isInt(quest.rewardCoins) ||
            quest.rewardCoins < 0 ||
            !isInt(quest.rewardStanding) ||
            quest.rewardStanding < 0
          ) {
            invariants.invalidInteraction += 1;
          }
          activeIds.add(quest.id);
        }
      }
    }
  }
  for (const eid of world.query(ResidentVisitorBonds)) {
    const bonds = world.getComponent(eid, ResidentVisitorBonds);
    if (bonds === undefined) continue;
    if (!Array.isArray(bonds.edges) || bonds.edges.length > VISITOR_BOND_MAX_EDGES) {
      invariants.invalidInteraction += 1;
      continue;
    }
    const seen = new Set<string>();
    for (const edge of bonds.edges) {
      if (
        typeof edge.visitorKey !== "string" ||
        edge.visitorKey.length === 0 ||
        seen.has(edge.visitorKey) ||
        !isInt(edge.familiarity) ||
        edge.familiarity < 0 ||
        edge.familiarity > 100 ||
        !isInt(edge.trust) ||
        edge.trust < 0 ||
        edge.trust > 100 ||
        !isInt(edge.affection) ||
        edge.affection < 0 ||
        edge.affection > 100 ||
        !isInt(edge.gifts) ||
        edge.gifts < 0 ||
        !isInt(edge.talkCount) ||
        edge.talkCount < 0 ||
        !isInt(edge.lastTick) ||
        edge.lastTick < 0
      ) {
        invariants.invalidInteraction += 1;
      }
      seen.add(edge.visitorKey);
    }
  }
  const summary = summarizeTownInteraction(world);
  return {
    visitors: summary.visitors,
    visitorWallets: summary.visitorWallets,
    inventoryUnits: summary.inventoryUnits,
    bonds: summary.bonds,
    activeQuests: summary.activeQuests,
    offers: summary.offers,
  };
}

function cloneHazardView(hazard: TownHazardView | null): TownHazardView | null {
  return hazard === null ? null : { ...hazard };
}

function cloneEnvironmentSummary(summary: TownEnvironmentSummary): TownEnvironmentSummary {
  return { ...summary, hazard: cloneHazardView(summary.hazard) };
}

function cloneHealthSummary(summary: TownHealthSummary): TownHealthSummary {
  return { ...summary };
}

function cloneIncidentView(incident: TownIncidentView | null): TownIncidentView | null {
  return incident === null ? null : { ...incident };
}

function cloneSecuritySummary(summary: TownSecuritySummary): TownSecuritySummary {
  return {
    ...summary,
    activeIncident: cloneIncidentView(summary.activeIncident),
    lastIncident: cloneIncidentView(summary.lastIncident),
  };
}

function isIntIn(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

function toIncidentView(incident: SecurityIncident | null | undefined): TownIncidentView | null {
  if (incident === null || incident === undefined) return null;
  return {
    id: incident.id,
    kind: incident.kind,
    day: incident.day,
    placeId: incident.placeId,
    severity: incident.severity,
    status: incident.status,
    victimId: incident.victimId,
    otherId: incident.otherId,
    responderId: incident.responderId,
    reportedTick: incident.reportedTick,
    resolveTick: incident.resolveTick,
    resolvedTick: incident.resolvedTick,
    lossCoins: incident.lossCoins,
    injuryHealthLoss: incident.injuryHealthLoss,
  };
}

function buildEnvironmentSummary(
  world: World,
  worldEid: number,
  stats: TownStatsComponent,
  invariants: InvariantCounters,
): TownEnvironmentSummary {
  const component = world.getComponent(worldEid, TownHazards) as
    | TownHazardsComponent
    | undefined;
  if (component === undefined || typeof component !== "object" || component === null) {
    invariants.invalidHazards += 1;
    return {
      season: "spring",
      year: 1,
      dayOfSeason: 1,
      temperature: 16,
      temperatureBand: "mild",
      hazard: null,
      hazardsStarted: stats.hazards ?? 0,
      hazardDays: stats.hazardDays ?? 0,
    };
  }
  if (!(SEASONS as readonly string[]).includes(component.season)) invariants.invalidHazards += 1;
  if (!isIntIn(component.year, 1, 1_000_000)) invariants.invalidHazards += 1;
  if (!isIntIn(component.dayOfSeason, 1, SEASON_DAYS)) invariants.invalidHazards += 1;
  if (!isIntIn(component.temperature, -20, 45)) invariants.invalidHazards += 1;
  if (component.temperatureBand !== temperatureBandFor(component.temperature)) {
    invariants.invalidHazards += 1;
  }
  if (!isIntIn(component.lastDailyDay, 1, 1_000_000)) invariants.invalidHazards += 1;
  if (!isIntIn(component.lastHazardDay, 0, 1_000_000)) invariants.invalidHazards += 1;
  if (!isIntIn(component.lastHazardEndDay, 0, 1_000_000)) invariants.invalidHazards += 1;
  let hazard: TownHazardView | null = null;
  if (component.activeHazard !== null && component.activeHazard !== undefined) {
    const h = component.activeHazard;
    const kindOk = (HAZARD_KINDS as readonly string[]).includes(h.kind);
    const severityOk = isIntIn(h.severity, 1, 3);
    const startOk = isIntIn(h.startDay, 1, 1_000_000);
    const endOk = isIntIn(h.endDay, 1, 1_000_000);
    if (!kindOk || !severityOk || !startOk || !endOk || h.endDay < h.startDay) {
      invariants.invalidHazards += 1;
    }
    const clock = world.getComponent(worldEid, TownClock);
    if (clock !== undefined && h.endDay < clock.day) invariants.invalidHazards += 1;
    hazard = {
      kind: h.kind,
      severity: h.severity,
      startDay: h.startDay,
      endDay: h.endDay,
    };
  }
  return {
    season: component.season,
    year: component.year,
    dayOfSeason: component.dayOfSeason,
    temperature: component.temperature,
    temperatureBand: component.temperatureBand,
    hazard,
    hazardsStarted: stats.hazards ?? 0,
    hazardDays: stats.hazardDays ?? 0,
  };
}

function buildHealthSummary(
  world: World,
  worldEid: number,
  stats: TownStatsComponent,
  invariants: InvariantCounters,
): TownHealthSummary {
  const day = world.getComponent(worldEid, TownClock)?.day ?? 1;
  const townHealth = world.getComponent(worldEid, TownHealth);
  if (townHealth === undefined) {
    invariants.invalidHealth += 1;
  } else {
    if (!isIntIn(townHealth.lastDailyDay, 1, 1_000_000)) invariants.invalidHealth += 1;
    if (!isIntIn(townHealth.lastOnsetDay, 0, 1_000_000)) invariants.invalidHealth += 1;
  }
  let count = 0;
  let sumHealth = 0;
  let sumImmunity = 0;
  let minHealth = Infinity;
  let maxHealth = -Infinity;
  let sick = 0;
  let symptomatic = 0;
  let incubating = 0;
  for (const eid of world.query(ResidentInfo)) {
    const health = world.getComponent(eid, ResidentHealth);
    if (health === undefined) {
      invariants.invalidHealth += 1;
      continue;
    }
    count += 1;
    if (!isIntIn(health.health, 1, 100)) invariants.invalidHealth += 1;
    if (!isIntIn(health.immunity, 0, 100)) invariants.invalidHealth += 1;
    if (!isIntIn(health.lastCheckDay, 1, 1_000_000)) invariants.invalidHealth += 1;
    if (!isIntIn(health.lastClinicDay, 0, 1_000_000)) invariants.invalidHealth += 1;
    const h = isIntIn(health.health, 1, 100) ? health.health : 100;
    const im = isIntIn(health.immunity, 0, 100) ? health.immunity : 0;
    sumHealth += h;
    sumImmunity += im;
    if (h < minHealth) minHealth = h;
    if (h > maxHealth) maxHealth = h;
    if (health.illness !== null && health.illness !== undefined) {
      sick += 1;
      const ill = health.illness;
      const valid =
        (ILLNESS_KINDS as readonly string[]).includes(ill.kind) &&
        isIntIn(ill.severity, 1, 3) &&
        isIntIn(ill.startDay, 1, 1_000_000) &&
        isIntIn(ill.symptomDay, 1, 1_000_000) &&
        isIntIn(ill.endDay, 1, 1_000_000) &&
        ill.symptomDay >= ill.startDay &&
        ill.endDay >= ill.symptomDay &&
        typeof ill.treated === "boolean" &&
        isIntIn(ill.treatmentDay, 0, 1_000_000) &&
        (!ill.treated || ill.treatmentDay >= ill.startDay) &&
        (ill.treated || ill.treatmentDay === 0);
      if (!valid) invariants.invalidHealth += 1;
      if (day >= ill.symptomDay && day <= ill.endDay) symptomatic += 1;
      else if (day < ill.symptomDay) incubating += 1;
    }
  }
  return {
    avgHealth: count > 0 ? roundTo(sumHealth / count, 2) : 0,
    minHealth: count > 0 ? minHealth : 0,
    maxHealth: count > 0 ? maxHealth : 0,
    avgImmunity: count > 0 ? roundTo(sumImmunity / count, 2) : 0,
    sick,
    symptomatic,
    incubating,
    illnesses: stats.illnesses ?? 0,
    recoveries: stats.recoveries ?? 0,
    illnessDeaths: stats.illnessDeaths ?? 0,
    clinicVisits: stats.clinicVisits ?? 0,
  };
}

function validateIncidentView(
  incident: SecurityIncident,
  expectPending: boolean,
  invariants: InvariantCounters,
): void {
  const statuses = expectPending
    ? ["pending"]
    : ["resolved", "prevented", "unresolved"];
  const valid =
    typeof incident.id === "string" &&
    incident.id.length > 0 &&
    (INCIDENT_KINDS as readonly string[]).includes(incident.kind) &&
    isIntIn(incident.day, 1, 1_000_000) &&
    typeof incident.placeId === "string" &&
    incident.placeId.length > 0 &&
    isIntIn(incident.severity, 1, 3) &&
    statuses.includes(incident.status) &&
    (incident.victimId === null || typeof incident.victimId === "string") &&
    (incident.otherId === null || typeof incident.otherId === "string") &&
    (incident.responderId === null || typeof incident.responderId === "string") &&
    isIntIn(incident.reportedTick, 0, Number.MAX_SAFE_INTEGER) &&
    isIntIn(incident.resolveTick, 0, Number.MAX_SAFE_INTEGER) &&
    incident.resolveTick >= incident.reportedTick &&
    (incident.resolvedTick === null ||
      (isIntIn(incident.resolvedTick, 0, Number.MAX_SAFE_INTEGER) &&
        incident.resolvedTick >= incident.reportedTick)) &&
    isIntIn(incident.lossCoins, 0, 1000) &&
    isIntIn(incident.injuryHealthLoss, 0, 100);
  if (!valid) invariants.invalidSecurity += 1;
}

function buildSecuritySummary(
  world: World,
  worldEid: number,
  stats: TownStatsComponent,
  invariants: InvariantCounters,
): TownSecuritySummary {
  const component = world.getComponent(worldEid, TownSecurity) as
    | TownSecurityComponent
    | undefined;
  if (component === undefined || typeof component !== "object" || component === null) {
    invariants.invalidSecurity += 1;
    return {
      level: 70,
      activeIncident: null,
      lastIncident: null,
      lastIncidentDay: 0,
      cooldownUntilDay: 0,
      patrols: 0,
      incidents: stats.incidents ?? 0,
      resolved: stats.incidentsResolved ?? 0,
      prevented: stats.incidentsPrevented ?? 0,
    };
  }
  if (!isIntIn(component.securityLevel, 0, 100)) invariants.invalidSecurity += 1;
  if (!isIntIn(component.lastDailyDay, 1, 1_000_000)) invariants.invalidSecurity += 1;
  if (!isIntIn(component.lastIncidentDay, 0, 1_000_000)) invariants.invalidSecurity += 1;
  if (!isIntIn(component.cooldownUntilDay, 0, 1_000_000)) invariants.invalidSecurity += 1;
  if (!isIntIn(component.patrols, 0, 1_000_000)) invariants.invalidSecurity += 1;
  if (component.activeIncident !== null && component.activeIncident !== undefined) {
    validateIncidentView(component.activeIncident, true, invariants);
  }
  if (component.lastIncident !== null && component.lastIncident !== undefined) {
    validateIncidentView(component.lastIncident, false, invariants);
  }
  if ((stats.incidentsResolved ?? 0) > (stats.incidents ?? 0)) {
    invariants.invalidSecurity += 1;
  }
  if ((stats.incidentsPrevented ?? 0) > (stats.incidentsResolved ?? 0)) {
    invariants.invalidSecurity += 1;
  }
  return {
    level: component.securityLevel,
    activeIncident: toIncidentView(component.activeIncident),
    lastIncident: toIncidentView(component.lastIncident),
    lastIncidentDay: component.lastIncidentDay,
    cooldownUntilDay: component.cooldownUntilDay,
    patrols: component.patrols,
    incidents: stats.incidents ?? 0,
    resolved: stats.incidentsResolved ?? 0,
    prevented: stats.incidentsPrevented ?? 0,
  };
}

function checkSpatialPosition(
  map: TownMap,
  transform: { readonly x: number; readonly y: number } | undefined,
  invariants: InvariantCounters,
  kind: "residents" | "animals",
): void {
  if (transform === undefined) {
    invariants.missingTransforms += 1;
    return;
  }
  if (
    !Number.isFinite(transform.x) ||
    !Number.isFinite(transform.y) ||
    transform.x < 0 ||
    transform.y < 0 ||
    transform.x >= map.width ||
    transform.y >= map.height
  ) {
    invariants.outOfBounds += 1;
    return;
  }
  const tileX = Math.floor(transform.x);
  const tileY = Math.floor(transform.y);
  if (!isWalkableTile(map, tileX, tileY)) {
    if (kind === "residents") invariants.unwalkableResidents += 1;
    else invariants.unwalkableAnimals += 1;
  }
}

function observeWorld(
  world: World,
  map: TownMap,
  worldEid: number,
  tick: number,
  expected: SimExpectations,
  invariants: InvariantCounters,
): Observation {
  invariants.samples += 1;
  const clock = world.getComponent(worldEid, TownClock) ?? clockForTick(tick);
  const weather = world.getComponent(worldEid, TownWeather)?.kind ?? "clear";
  const stats = { ...currentStats(world, worldEid) };
  const aiBase = world.getComponent(worldEid, TownAIStats);
  const aiStats: TownAIStatsComponent = aiBase !== undefined ? { ...aiBase } : defaultAiStats();

  const activityCounts = emptyActivityCounts();
  const brainCounts = { bt: 0, ai: 0 };
  let aiDirectives = 0;
  const needsSums = emptyNeeds();
  let needsMin: TownNeedsAverages | null = null;
  let needsMax: TownNeedsAverages | null = null;
  const emotionSums = emptyEmotions();
  let emotionMin: TownEmotionsAverages | null = null;
  let emotionMax: TownEmotionsAverages | null = null;
  const residents: TownResidentSample[] = [];
  const residentLifecycleAcc = {
    ageGroups: { child: 0, teen: 0, adult: 0, elder: 0 } as Record<AgeGroup, number>,
    sex: { male: 0, female: 0 },
    households: new Set<string>(),
    marriedResidents: 0,
    pregnancies: 0,
    occupations: Object.fromEntries(RESIDENT_ROLES.map((role) => [role, 0])) as Record<string, number>,
    genMin: Infinity,
    genMax: -Infinity,
    genSum: 0,
    genCount: 0,
    genCounts: {} as Record<string, number>,
  };

  const residentTempAcc = {
    sum: {} as Record<ResidentGeneLocus, number>,
    min: {} as Record<ResidentGeneLocus, number>,
    max: {} as Record<ResidentGeneLocus, number>,
    count: 0,
  };
  for (const locus of RESIDENT_GENE_LOCI) {
    residentTempAcc.sum[locus] = 0;
    residentTempAcc.min[locus] = Infinity;
    residentTempAcc.max[locus] = -Infinity;
  }

  const societyAcc = {
    memoryTotal: 0,
    memoryMax: 0,
    memoryImportanceSum: 0,
    memoryKinds: {} as Record<string, number>,
    relEdges: 0,
    relMax: 0,
    relFriends: 0,
    relCloseFriends: 0,
    relRivals: 0,
    sumAffection: 0,
    sumTrust: 0,
    sumFamiliarity: 0,
    sumConflict: 0,
    edgeCount: 0,
    skillSums: emptySkillAverages(),
    skillMax: 0,
    roleSkillSum: 0,
    roleSkillCount: 0,
    socialSum: 0,
    learningSum: 0,
  };

  const residentEids = world.query(ResidentInfo);
  const livingResidentIds = new Set<string>();
  for (const eid of residentEids) {
    const info = world.getComponent(eid, ResidentInfo);
    if (info !== undefined) livingResidentIds.add(info.id);
  }
  if (residentEids.length !== stats.residents) {
    invariants.residentCountMismatch += 1;
  }
  if (residentEids.length > expected.residentCap) {
    invariants.residentCountOverCap += 1;
  }
  for (const eid of residentEids) {
    const info = world.getComponent(eid, ResidentInfo);
    const state = world.getComponent(eid, ResidentState);
    const needs = world.getComponent(eid, ResidentNeeds);
    const transform = world.getTransform(eid);
    const lifecycle = world.getComponent(eid, ResidentLifecycle);
    const family = world.getComponent(eid, ResidentFamily);
    checkSpatialPosition(map, transform, invariants, "residents");
    if (info === undefined || state === undefined || needs === undefined) continue;
    if (!isValidResidentLifecycle(lifecycle, family)) {
      invariants.invalidResidentLifecycles += 1;
    }
    residentLifecycleAcc.ageGroups[info.ageGroup] = (residentLifecycleAcc.ageGroups[info.ageGroup] ?? 0) + 1;
    if (lifecycle !== undefined) {
      residentLifecycleAcc.sex[lifecycle.sex] += 1;
      if (lifecycle.pregnancy !== null) residentLifecycleAcc.pregnancies += 1;
    }
    if (family !== undefined && family.spouseId !== null) {
      residentLifecycleAcc.marriedResidents += 1;
    }
    residentLifecycleAcc.households.add(info.homeId);
    residentLifecycleAcc.occupations[info.role] = (residentLifecycleAcc.occupations[info.role] ?? 0) + 1;

    for (const key of NEED_KEYS) {
      const value = needs[key];
      if (!Number.isInteger(value) || value < 0 || value > 100) {
        invariants.invalidNeeds += 1;
      }
      needsSums[key] += value;
    }
    if (needsMin === null || needsMax === null) {
      needsMin = {
        hunger: needs.hunger,
        thirst: needs.thirst,
        energy: needs.energy,
        social: needs.social,
        hygiene: needs.hygiene,
      };
      needsMax = {
        hunger: needs.hunger,
        thirst: needs.thirst,
        energy: needs.energy,
        social: needs.social,
        hygiene: needs.hygiene,
      };
    } else {
      for (const key of NEED_KEYS) {
        if (needs[key] < needsMin[key]) needsMin[key] = needs[key];
        if (needs[key] > needsMax[key]) needsMax[key] = needs[key];
      }
    }
    const emotions = world.getComponent(eid, Emotions) as EmotionsComponent | undefined;
    const emo: TownEmotionsAverages =
      emotions !== undefined
        ? {
            fear: emotions.fear,
            joy: emotions.joy,
            anger: emotions.anger,
            sadness: emotions.sadness,
            disgust: emotions.disgust,
          }
        : emptyEmotions();
    for (const key of EMOTION_KEYS) emotionSums[key] += emo[key];
    if (emotionMin === null || emotionMax === null) {
      emotionMin = { ...emo };
      emotionMax = { ...emo };
    } else {
      for (const key of EMOTION_KEYS) {
        if (emo[key] < emotionMin[key]) emotionMin[key] = emo[key];
        if (emo[key] > emotionMax[key]) emotionMax[key] = emo[key];
      }
    }
    const residentGenome = world.getComponent(eid, ResidentGenome);
    let residentGeneration = 0;
    if (residentGenome !== undefined) {
      residentGeneration = residentGenome.generation;
      residentLifecycleAcc.genCount += 1;
      residentLifecycleAcc.genSum += residentGenome.generation;
      if (residentGenome.generation < residentLifecycleAcc.genMin) residentLifecycleAcc.genMin = residentGenome.generation;
      if (residentGenome.generation > residentLifecycleAcc.genMax) residentLifecycleAcc.genMax = residentGenome.generation;
      const genKey = String(residentGenome.generation);
      residentLifecycleAcc.genCounts[genKey] = (residentLifecycleAcc.genCounts[genKey] ?? 0) + 1;
      const temperament = expressResidentGenome(residentGenome);
      residentTempAcc.count += 1;
      for (const locus of RESIDENT_GENE_LOCI) {
        const value = temperament[locus]!;
        residentTempAcc.sum[locus] += value;
        if (value < residentTempAcc.min[locus]) residentTempAcc.min[locus] = value;
        if (value > residentTempAcc.max[locus]) residentTempAcc.max[locus] = value;
      }
    }
    activityCounts[state.activity] = (activityCounts[state.activity] ?? 0) + 1;
    brainCounts[state.brain] = (brainCounts[state.brain] ?? 0) + 1;
    if (world.hasComponent(eid, ResidentDirective)) aiDirectives += 1;

    const memory = world.getComponent(eid, ResidentMemory);
    if (!isValidMemoryComponent(memory)) invariants.invalidMemory += 1;
    if (memory !== undefined && memory.memories.length > MEMORY_MAX_ENTRIES) {
      invariants.memoryOverCapacity += 1;
    }
    const memoryCount = memory?.memories.length ?? 0;
    societyAcc.memoryTotal += memoryCount;
    if (memoryCount > societyAcc.memoryMax) societyAcc.memoryMax = memoryCount;
    for (const entry of memory?.memories ?? []) {
      societyAcc.memoryImportanceSum += entry.importance;
      societyAcc.memoryKinds[entry.kind] = (societyAcc.memoryKinds[entry.kind] ?? 0) + 1;
    }

    const relationships = world.getComponent(eid, ResidentRelationships);
    if (!isValidRelationshipsComponent(relationships)) invariants.invalidRelationships += 1;
    if (relationships !== undefined && relationships.edges.length > RELATIONSHIP_MAX_EDGES) {
      invariants.relationshipOverCapacity += 1;
    }
    const edges = relationships?.edges ?? [];
    societyAcc.relEdges += edges.length;
    if (edges.length > societyAcc.relMax) societyAcc.relMax = edges.length;
    let residentFriendCount = 0;
    let residentRivalCount = 0;
    let residentAffectionSum = 0;
    let residentTrustSum = 0;
    for (const edge of edges) {
      if (edge.id === info.id) invariants.invalidRelationships += 1;
      if (!livingResidentIds.has(edge.id)) invariants.relationshipsWithDeadEdges += 1;
      const kind = classifyRelationship(edge);
      if (kind === "friend" || kind === "close_friend") {
        societyAcc.relFriends += 1;
        residentFriendCount += 1;
      }
      if (kind === "close_friend") societyAcc.relCloseFriends += 1;
      if (kind === "rival") {
        societyAcc.relRivals += 1;
        residentRivalCount += 1;
      }
      societyAcc.sumAffection += edge.affection;
      societyAcc.sumTrust += edge.trust;
      societyAcc.sumFamiliarity += edge.familiarity;
      societyAcc.sumConflict += edge.conflict;
      societyAcc.edgeCount += 1;
      residentAffectionSum += edge.affection;
      residentTrustSum += edge.trust;
    }

    const skills = world.getComponent(eid, ResidentSkills);
    if (!isValidSkillsComponent(skills)) invariants.invalidSkills += 1;
    for (const id of SKILL_IDS) {
      const level = skillLevel(skills, id);
      societyAcc.skillSums[id] = (societyAcc.skillSums[id] ?? 0) + level;
      if (level > societyAcc.skillMax) societyAcc.skillMax = level;
    }
    const socialSkill = skillLevel(skills, "social");
    const learningSkill = skillLevel(skills, "learning");
    societyAcc.socialSum += socialSkill;
    societyAcc.learningSum += learningSkill;
    const rolePrimary = rolePrimarySkillFor(info.role);
    const roleSkill = rolePrimary !== null ? skillLevel(skills, rolePrimary) : 0;
    if (rolePrimary !== null) {
      societyAcc.roleSkillSum += roleSkill;
      societyAcc.roleSkillCount += 1;
    }
    const residentTopSkill = topSkills(skills, 1)[0] ?? null;
    const residentEconomy = world.getComponent(eid, ResidentEconomy);
    const residentHealth = world.getComponent(eid, ResidentHealth);
    const residentIllness = residentHealth?.illness ?? null;
    const residentSymptomatic =
      residentIllness !== null &&
      clock.day >= residentIllness.symptomDay &&
      clock.day <= residentIllness.endDay;

    residents.push({
      id: info.id,
      name: info.name,
      role: info.role,
      ageGroup: info.ageGroup,
      sex: lifecycle?.sex ?? "female",
      ageDays: lifecycle !== undefined ? Math.floor(lifecycle.ageTicks / TOWN_TICKS_PER_DAY) : 0,
      generation: residentGeneration,
      spouseId: family?.spouseId ?? null,
      childrenCount: family?.childrenIds.length ?? 0,
      activity: state.activity,
      goal: state.goal,
      brain: state.brain,
      placeId: state.placeId,
      indoor: state.indoor,
      needs: {
        hunger: needs.hunger,
        thirst: needs.thirst,
        energy: needs.energy,
        social: needs.social,
        hygiene: needs.hygiene,
      },
      emotions: emo,
      memoryCount,
      relationshipCount: edges.length,
      friendCount: residentFriendCount,
      rivalCount: residentRivalCount,
      avgAffection: edges.length > 0 ? roundTo(residentAffectionSum / edges.length, 2) : 0,
      avgTrust: edges.length > 0 ? roundTo(residentTrustSum / edges.length, 2) : 0,
      topSkill: residentTopSkill !== null ? { ...residentTopSkill } : null,
      roleSkill,
      socialSkill,
      wallet: Math.max(0, Math.trunc(residentEconomy?.wallet ?? 0)),
      health: residentHealth?.health ?? 100,
      immunity: residentHealth?.immunity ?? 45,
      illnessKind: residentIllness?.kind ?? null,
      illnessSeverity: residentIllness?.severity ?? 0,
      illnessTreated: residentIllness?.treated ?? false,
      symptomatic: residentSymptomatic,
      x: roundTo(transform?.x ?? 0, 2),
      y: roundTo(transform?.y ?? 0, 2),
    });
  }

  const wildBySpecies: Record<string, number> = {};
  for (const species of WILDLIFE_SPECIES) wildBySpecies[species] = 0;
  const domesticBySpecies: Record<string, number> = {};
  for (const species of DOMESTIC_SPECIES) domesticBySpecies[species] = 0;
  const ageClasses: TownAnimalAgeClasses = { juvenile: 0, adult: 0, elder: 0 };
  const ageClassesBySpecies: Record<string, TownAnimalAgeClasses> = {};
  for (const species of [...WILDLIFE_SPECIES, ...DOMESTIC_SPECIES]) {
    ageClassesBySpecies[species] = { juvenile: 0, adult: 0, elder: 0 };
  }
  let genMin = Infinity;
  let genMax = -Infinity;
  let genSum = 0;
  let genCount = 0;
  const genCounts: Record<string, number> = {};
  const phenoOverall = { sum: emptyPhenotypeAverages(), min: {} as PhenotypeAverages, max: {} as PhenotypeAverages, count: 0 };
  const phenoWild = { sum: emptyPhenotypeAverages(), min: {} as PhenotypeAverages, max: {} as PhenotypeAverages, count: 0 };
  const phenoDomestic = { sum: emptyPhenotypeAverages(), min: {} as PhenotypeAverages, max: {} as PhenotypeAverages, count: 0 };
  for (const locus of ANIMAL_GENE_LOCI) {
    phenoOverall.min[locus] = Infinity;
    phenoOverall.max[locus] = -Infinity;
    phenoWild.min[locus] = Infinity;
    phenoWild.max[locus] = -Infinity;
    phenoDomestic.min[locus] = Infinity;
    phenoDomestic.max[locus] = -Infinity;
  }
  const speciesPheno = new Map<string, { sum: PhenotypeAverages; count: number }>();
  const addPheno = (
    bucket: { sum: PhenotypeAverages; min: PhenotypeAverages; max: PhenotypeAverages; count: number },
    values: PhenotypeAverages,
  ): void => {
    bucket.count += 1;
    for (const locus of ANIMAL_GENE_LOCI) {
      const value = values[locus]!;
      bucket.sum[locus] += value;
      if (value < bucket.min[locus]) bucket.min[locus] = value;
      if (value > bucket.max[locus]) bucket.max[locus] = value;
    }
  };
  let totalAnimals = 0;
  let wildlifeCount = 0;
  let domesticCount = 0;
  const animalPositions: TownAnimalHistorySample[] = [];
  for (const eid of world.query(AnimalInfo)) {
    const info = world.getComponent(eid, AnimalInfo);
    const animalTransform = world.getTransform(eid);
    checkSpatialPosition(map, animalTransform, invariants, "animals");
    if (info === undefined) continue;
    totalAnimals += 1;
    if (info.wild) {
      wildlifeCount += 1;
      wildBySpecies[info.species] = (wildBySpecies[info.species] ?? 0) + 1;
    } else {
      domesticCount += 1;
      domesticBySpecies[info.species] = (domesticBySpecies[info.species] ?? 0) + 1;
    }
    const genome = world.getComponent(eid, AnimalGenome);
    const lifecycle = world.getComponent(eid, AnimalLifecycle);
    if (!isValidGenomeComponent(genome)) invariants.invalidGenomes += 1;
    if (!isValidLifecycleComponent(lifecycle)) invariants.invalidLifecycles += 1;
    const ageClass: AnimalAgeClass = lifecycle !== undefined ? ageClassFor(lifecycle) : "adult";
    const speciesAges = ageClassesBySpecies[info.species]!;
    ageClasses[ageClass] += 1;
    speciesAges[ageClass] += 1;
    animalPositions.push({
      id: `a${eid}`,
      species: info.species,
      wild: info.wild,
      x: roundTo(animalTransform?.x ?? 0, 2),
      y: roundTo(animalTransform?.y ?? 0, 2),
      ageClass,
      generation: genome?.generation ?? 0,
      behavior: world.getComponent(eid, AnimalState)?.behavior ?? "wander",
    });
    if (genome !== undefined && isValidGenomeComponent(genome)) {
      genCount += 1;
      genSum += genome.generation;
      if (genome.generation < genMin) genMin = genome.generation;
      if (genome.generation > genMax) genMax = genome.generation;
      const key = String(genome.generation);
      genCounts[key] = (genCounts[key] ?? 0) + 1;
      const phenotype = expressAnimalGenome(genome);
      addPheno(phenoOverall, phenotype);
      addPheno(info.wild ? phenoWild : phenoDomestic, phenotype);
      let sp = speciesPheno.get(info.species);
      if (sp === undefined) {
        sp = { sum: emptyPhenotypeAverages(), count: 0 };
        speciesPheno.set(info.species, sp);
      }
      sp.count += 1;
      for (const locus of ANIMAL_GENE_LOCI) sp.sum[locus] += phenotype[locus]!;
    }
  }
  for (const species of [...WILDLIFE_SPECIES, ...DOMESTIC_SPECIES]) {
    const cap = expected.speciesCaps[species] ?? 0;
    if ((wildBySpecies[species] ?? 0) + (domesticBySpecies[species] ?? 0) > cap) {
      invariants.speciesOverBase += 1;
    }
  }
  if (totalAnimals > expected.animalCap) {
    invariants.animalCountOverBase += 1;
  }

  const statsFromBucket = (
    bucket: { sum: PhenotypeAverages; min: PhenotypeAverages; max: PhenotypeAverages; count: number },
  ): PhenotypeStats => {
    const out = emptyPhenotypeStats();
    if (bucket.count === 0) return out;
    for (const locus of ANIMAL_GENE_LOCI) {
      out[locus] = {
        avg: roundTo(bucket.sum[locus] / bucket.count, 4),
        min: roundTo(bucket.min[locus], 4),
        max: roundTo(bucket.max[locus], 4),
      };
    }
    return out;
  };
  const bySpeciesPhenotypes: Record<string, PhenotypeAverages> = {};
  for (const [species, entry] of speciesPheno.entries()) {
    if (entry.count === 0) continue;
    const avg = emptyPhenotypeAverages();
    for (const locus of ANIMAL_GENE_LOCI) avg[locus] = roundTo(entry.sum[locus] / entry.count, 4);
    bySpeciesPhenotypes[species] = avg;
  }

  const forageComponent = world.getComponent(worldEid, TownForage);
  const ecologyComponent = world.getComponent(worldEid, TownEcology);
  const forageSummary = summarizeForage(forageComponent, ecologyComponent);
  if (ecologyComponent === undefined || forageSummary.ecology === null || !forageSummary.ecology.valid) {
    invariants.invalidEcology += 1;
  }
  if (forageComponent === undefined) {
    invariants.invalidForage += 1;
  } else {
    for (const biome of FORAGE_BIOMES) {
      const pool = forageComponent.biomes?.[biome];
      if (
        pool === undefined ||
        !Number.isFinite(pool.biomass) ||
        !Number.isFinite(pool.capacity) ||
        pool.biomass < -1e-6 ||
        pool.capacity < 0 ||
        pool.biomass > pool.capacity + 1e-3
      ) {
        invariants.invalidForage += 1;
      }
    }
  }

  const residentTemperament: TownResidentTemperamentSummary = emptyTemperamentSummary();
  if (residentTempAcc.count > 0) {
    for (const locus of RESIDENT_GENE_LOCI) {
      residentTemperament.avg[locus] = roundTo(
        residentTempAcc.sum[locus] / residentTempAcc.count,
        4,
      );
      residentTemperament.min[locus] = roundTo(residentTempAcc.min[locus], 4);
      residentTemperament.max[locus] = roundTo(residentTempAcc.max[locus], 4);
    }
  }

  const counts: Record<string, number> = {};
  for (const eid of world.entityIds()) {
    const kind = world.getKind(eid);
    if (kind === undefined) continue;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }

  const workerTargets = initialResidentRoleCounts(expected.initialResidents);
  const targetOccupations: Record<string, number> = {};
  for (const role of Object.keys(workerTargets)) targetOccupations[role] = workerTargets[role as ResidentRole] ?? 0;
  const missingWorkerRoles = WORKER_ROLES.filter(
    (role) => (workerTargets[role] ?? 0) > 0 && (residentLifecycleAcc.occupations[role] ?? 0) === 0,
  );
  const residentLifecycle: TownResidentLifecycleSummary = {
    population: residentEids.length,
    ageGroups: { ...residentLifecycleAcc.ageGroups },
    sex: { ...residentLifecycleAcc.sex },
    generations: {
      min: residentLifecycleAcc.genCount > 0 ? residentLifecycleAcc.genMin : 0,
      max: residentLifecycleAcc.genCount > 0 ? residentLifecycleAcc.genMax : 0,
      mean:
        residentLifecycleAcc.genCount > 0
          ? roundTo(residentLifecycleAcc.genSum / residentLifecycleAcc.genCount, 3)
          : 0,
      maxGeneration: stats.residentMaxGeneration,
      counts: sortRecord(residentLifecycleAcc.genCounts),
    },
    households: residentLifecycleAcc.households.size,
    couples: Math.floor(residentLifecycleAcc.marriedResidents / 2),
    pregnancies: residentLifecycleAcc.pregnancies,
    occupations: { ...residentLifecycleAcc.occupations },
    targetOccupations,
    missingWorkerRoles,
  };

  const skillAverages = emptySkillAverages();
  if (residentEids.length > 0) {
    for (const id of SKILL_IDS) {
      skillAverages[id] = roundTo((societyAcc.skillSums[id] ?? 0) / residentEids.length, 2);
    }
  }
  const societySummary: TownSocietySummary = {
    memories: {
      total: societyAcc.memoryTotal,
      avgPerResident:
        residentEids.length > 0 ? roundTo(societyAcc.memoryTotal / residentEids.length, 2) : 0,
      maxPerResident: societyAcc.memoryMax,
      capacity: MEMORY_MAX_ENTRIES,
      avgImportance:
        societyAcc.memoryTotal > 0
          ? roundTo(societyAcc.memoryImportanceSum / societyAcc.memoryTotal, 2)
          : 0,
      kinds: sortRecord(societyAcc.memoryKinds),
    },
    relationships: {
      edges: societyAcc.relEdges,
      avgPerResident:
        residentEids.length > 0 ? roundTo(societyAcc.relEdges / residentEids.length, 2) : 0,
      maxPerResident: societyAcc.relMax,
      maxEdges: RELATIONSHIP_MAX_EDGES,
      avgAffection:
        societyAcc.edgeCount > 0 ? roundTo(societyAcc.sumAffection / societyAcc.edgeCount, 2) : 0,
      avgTrust:
        societyAcc.edgeCount > 0 ? roundTo(societyAcc.sumTrust / societyAcc.edgeCount, 2) : 0,
      avgFamiliarity:
        societyAcc.edgeCount > 0
          ? roundTo(societyAcc.sumFamiliarity / societyAcc.edgeCount, 2)
          : 0,
      avgConflict:
        societyAcc.edgeCount > 0 ? roundTo(societyAcc.sumConflict / societyAcc.edgeCount, 2) : 0,
      friends: societyAcc.relFriends,
      closeFriends: societyAcc.relCloseFriends,
      rivals: societyAcc.relRivals,
    },
    skills: {
      avgBySkill: skillAverages,
      topSkills: SKILL_IDS.map((id) => ({ id, avg: skillAverages[id] }))
        .sort((a, b) => b.avg - a.avg || SKILL_IDS.indexOf(a.id) - SKILL_IDS.indexOf(b.id))
        .slice(0, 5),
      avgRoleSkill:
        societyAcc.roleSkillCount > 0
          ? roundTo(societyAcc.roleSkillSum / societyAcc.roleSkillCount, 2)
          : 0,
      avgSocial:
        residentEids.length > 0 ? roundTo(societyAcc.socialSum / residentEids.length, 2) : 0,
      avgLearning:
        residentEids.length > 0 ? roundTo(societyAcc.learningSum / residentEids.length, 2) : 0,
      maxLevel: societyAcc.skillMax,
    },
    stats: {
      memoriesRecorded: stats.memoriesRecorded,
      memoriesForgotten: stats.memoriesForgotten,
      friendshipsFormed: stats.friendshipsFormed,
      conflicts: stats.conflicts,
      skillLevelUps: stats.skillLevelUps,
      relationshipEdgesFormed: stats.relationshipEdgesFormed,
      relationshipEdgesPruned: stats.relationshipEdgesPruned,
    },
  };

  const economy = buildEconomySummary(world, worldEid, map, stats, invariants);
  const interiors = buildInteriorSummary(world, map, worldEid, invariants);
  const interaction = buildInteractionSummary(world, invariants);
  const environment = buildEnvironmentSummary(world, worldEid, stats, invariants);
  const healthSummary = buildHealthSummary(world, worldEid, stats, invariants);
  const security = buildSecuritySummary(world, worldEid, stats, invariants);

  return {
    tick,
    clock: { ...clock },
    weather,
    activityCounts,
    brainCounts,
    aiDirectives,
    residentsCount: residentEids.length,
    needsSums,
    needsMin,
    needsMax,
    emotionSums,
    emotionMin,
    emotionMax,
    residents,
    animalPositions,
    animals: {
      total: totalAnimals,
      wildlife: wildlifeCount,
      domestic: domesticCount,
      wildBySpecies,
      domesticBySpecies,
      ageClasses,
      ageClassesBySpecies,
      generations: {
        min: genCount > 0 ? genMin : 0,
        max: genCount > 0 ? genMax : 0,
        mean: genCount > 0 ? roundTo(genSum / genCount, 3) : 0,
        maxGeneration: stats.maxGeneration,
        counts: sortRecord(genCounts),
      },
      phenotypes: {
        overall: statsFromBucket(phenoOverall),
        wild: statsFromBucket(phenoWild),
        domestic: statsFromBucket(phenoDomestic),
        bySpecies: bySpeciesPhenotypes,
      },
    },
    forage: forageSummary,
    residentTemperament,
    residentLifecycle,
    society: societySummary,
    economy,
    interiors,
    interaction,
    environment,
    health: healthSummary,
    security,
    countsByKind: sortRecord(counts),
    entityTotal: world.entityCount(),
    stats,
    aiStats,
    timeOfDay: formatTimeOfDay(clock.minuteOfDay),
  };
}

function observationNeedsStats(obs: Observation): TownNeedsStats {
  return needsStatsFrom(obs.needsSums, obs.residentsCount, obs.needsMin, obs.needsMax);
}

function observationEmotionsStats(obs: Observation): TownEmotionsStats {
  return emotionsStatsFrom(
    obs.emotionSums,
    obs.residentsCount,
    obs.emotionMin,
    obs.emotionMax,
  );
}

function buildTownTraceSample(
  obs: Observation,
  sampleIndex: number,
  msPerTick: number,
): TownTraceSample {
  return {
    type: "sample",
    sampleIndex,
    tick: obs.tick,
    day: obs.clock.day,
    minuteOfDay: obs.clock.minuteOfDay,
    timeOfDay: obs.timeOfDay,
    phase: obs.clock.phase,
    weekday: obs.clock.weekday,
    weather: obs.weather,
    season: obs.environment.season,
    year: obs.environment.year,
    dayOfSeason: obs.environment.dayOfSeason,
    temperature: obs.environment.temperature,
    temperatureBand: obs.environment.temperatureBand,
    hazard: cloneHazardView(obs.environment.hazard),
    healthAvg: obs.health.avgHealth,
    sickCount: obs.health.sick,
    securityLevel: obs.security.level,
    activeIncidentKind: obs.security.activeIncident?.kind ?? null,
    counts: { ...obs.countsByKind },
    animalCounts: cloneAnimalCounts(obs.animals),
    activityCounts: { ...obs.activityCounts },
    brainCounts: { ...obs.brainCounts },
    aiDirectives: obs.aiDirectives,
    needsAvg: observationNeedsStats(obs).avg,
    emotionsAvg: observationEmotionsStats(obs).avg,
    entityTotal: obs.entityTotal,
    stats: { ...obs.stats },
    forage: cloneForageSummary(obs.forage),
    residentTemperamentAvg: { ...obs.residentTemperament.avg },
    residentLifecycle: cloneResidentLifecycle(obs.residentLifecycle),
    society: cloneSocietySummary(obs.society),
    economy: cloneEconomySummary(obs.economy),
    interiors: cloneInteriorSummary(obs.interiors),
    interaction: { ...obs.interaction },
    environment: cloneEnvironmentSummary(obs.environment),
    health: cloneHealthSummary(obs.health),
    security: cloneSecuritySummary(obs.security),
    msPerTick: roundTo(msPerTick, 3),
    residents: obs.residents.map((row) => ({
      ...row,
      needs: { ...row.needs },
      topSkill: row.topSkill !== null ? { ...row.topSkill } : null,
    })),
    animals: obs.animalPositions.map((row) => ({ ...row })),
  };
}

// ---------------------------------------------------------------------------
// JSONL trace writer
// ---------------------------------------------------------------------------

function writeAll(fd: number, text: string): void {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("town-sim: failed to write trace file");
    offset += written;
  }
}

class TownJsonlWriter {
  private fd: number | null = null;

  constructor(readonly path: string) {}

  open(): void {
    if (this.fd !== null) throw new Error(`town-sim: trace already open (${this.path})`);
    mkdirSync(dirname(this.path), { recursive: true });
    this.fd = openSync(this.path, "w");
  }

  write(value: unknown): void {
    if (this.fd === null) throw new Error(`town-sim: trace is not open (${this.path})`);
    writeAll(this.fd, `${JSON.stringify(value)}\n`);
  }

  close(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    closeSync(fd);
  }

  closeQuietly(): void {
    try {
      this.close();
    } catch {
      // best-effort cleanup after a write failure / exception path
    }
  }
}

// ---------------------------------------------------------------------------
// Day accumulation
// ---------------------------------------------------------------------------

interface DayAccumulator {
  day: number;
  events: TownEventCounts;
  observations: number;
  activityCounts: Record<ActivityCode, number>;
  needsSums: TownNeedsAverages;
  needsCount: number;
  needsMin: TownNeedsAverages | null;
  needsMax: TownNeedsAverages | null;
  emotionSums: TownEmotionsAverages;
  emotionCount: number;
  emotionMin: TownEmotionsAverages | null;
  emotionMax: TownEmotionsAverages | null;
  minAnimalTotal: number;
  maxAnimalTotal: number;
  minWildlife: number;
  maxWildlife: number;
  minDomestic: number;
  maxDomestic: number;
  stepElapsedMs: number;
  lastObservation: Observation | null;
}

function createDayAccumulator(day: number): DayAccumulator {
  return {
    day,
    events: emptyEventCounts(),
    observations: 0,
    activityCounts: emptyActivityCounts(),
    needsSums: emptyNeeds(),
    needsCount: 0,
    needsMin: null,
    needsMax: null,
    emotionSums: emptyEmotions(),
    emotionCount: 0,
    emotionMin: null,
    emotionMax: null,
    minAnimalTotal: Infinity,
    maxAnimalTotal: -Infinity,
    minWildlife: Infinity,
    maxWildlife: -Infinity,
    minDomestic: Infinity,
    maxDomestic: -Infinity,
    stepElapsedMs: 0,
    lastObservation: null,
  };
}

function updateAnimalBounds(acc: DayAccumulator, stats: TownStatsComponent): void {
  const total = stats.wildlife + stats.domestic;
  if (total < acc.minAnimalTotal) acc.minAnimalTotal = total;
  if (total > acc.maxAnimalTotal) acc.maxAnimalTotal = total;
  if (stats.wildlife < acc.minWildlife) acc.minWildlife = stats.wildlife;
  if (stats.wildlife > acc.maxWildlife) acc.maxWildlife = stats.wildlife;
  if (stats.domestic < acc.minDomestic) acc.minDomestic = stats.domestic;
  if (stats.domestic > acc.maxDomestic) acc.maxDomestic = stats.domestic;
}

function accumulateObservation(acc: DayAccumulator, obs: Observation): void {
  acc.observations += 1;
  for (const code of ACTIVITY_CODES) {
    acc.activityCounts[code] += obs.activityCounts[code] ?? 0;
  }
  if (obs.residentsCount > 0) {
    if (obs.needsMin !== null && obs.needsMax !== null) {
      if (acc.needsMin === null || acc.needsMax === null) {
        acc.needsMin = { ...obs.needsMin };
        acc.needsMax = { ...obs.needsMax };
      } else {
        for (const key of NEED_KEYS) {
          if (obs.needsMin[key] < acc.needsMin[key]) acc.needsMin[key] = obs.needsMin[key];
          if (obs.needsMax[key] > acc.needsMax[key]) acc.needsMax[key] = obs.needsMax[key];
        }
      }
    }
    for (const key of NEED_KEYS) acc.needsSums[key] += obs.needsSums[key];
    acc.needsCount += obs.residentsCount;
    if (obs.emotionMin !== null && obs.emotionMax !== null) {
      if (acc.emotionMin === null || acc.emotionMax === null) {
        acc.emotionMin = { ...obs.emotionMin };
        acc.emotionMax = { ...obs.emotionMax };
      } else {
        for (const key of EMOTION_KEYS) {
          if (obs.emotionMin[key] < acc.emotionMin[key]) acc.emotionMin[key] = obs.emotionMin[key];
          if (obs.emotionMax[key] > acc.emotionMax[key]) acc.emotionMax[key] = obs.emotionMax[key];
        }
      }
    }
    for (const key of EMOTION_KEYS) acc.emotionSums[key] += obs.emotionSums[key];
    acc.emotionCount += obs.residentsCount;
  }
  acc.lastObservation = obs;
}

function finalizeDayMetrics(
  acc: DayAccumulator,
  endObs: Observation,
  day: number,
  seed: number,
  snapshotBytes: number,
): TownDayMetrics {
  const startTick = (day - 1) * TOWN_TICKS_PER_DAY;
  const endTick = day * TOWN_TICKS_PER_DAY;
  const weatherSequence: WeatherKind[] = [];
  for (let tick = startTick; tick < endTick; tick += 1) {
    const kind = weatherForTick(tick, seed);
    if (weatherSequence.length === 0 || weatherSequence[weatherSequence.length - 1] !== kind) {
      weatherSequence.push(kind);
    }
  }
  const observedNeeds = needsStatsFrom(acc.needsSums, acc.needsCount, acc.needsMin, acc.needsMax);
  const observedEmotions = emotionsStatsFrom(
    acc.emotionSums,
    acc.emotionCount,
    acc.emotionMin,
    acc.emotionMax,
  );
  return {
    day,
    weekday: weekdayForDay(day),
    weekend: isWeekendDay(day),
    startTick,
    endTick,
    weather: weatherSequence[weatherSequence.length - 1] ?? "clear",
    weatherSequence,
    residents: endObs.residentsCount,
    activityCounts: { ...acc.activityCounts },
    endActivities: { ...endObs.activityCounts },
    observations: acc.observations,
    needs: observationNeedsStats(endObs),
    observedNeeds,
    observedEmotions,
    endEmotions: observationEmotionsStats(endObs).avg,
    brainCounts: { ...endObs.brainCounts },
    aiDirectives: endObs.aiDirectives,
    animals: {
      ...cloneAnimalCounts(endObs.animals),
      minTotal: acc.minAnimalTotal,
      maxTotal: acc.maxAnimalTotal,
      minWildlife: acc.minWildlife,
      maxWildlife: acc.maxWildlife,
      minDomestic: acc.minDomestic,
      maxDomestic: acc.maxDomestic,
    },
    forage: cloneForageSummary(endObs.forage),
    residentTemperament: cloneTemperamentSummary(endObs.residentTemperament),
    residentLifecycle: cloneResidentLifecycle(endObs.residentLifecycle),
    society: cloneSocietySummary(endObs.society),
    economy: cloneEconomySummary(endObs.economy),
    interiors: cloneInteriorSummary(endObs.interiors),
    interaction: { ...endObs.interaction },
    environment: cloneEnvironmentSummary(endObs.environment),
    health: cloneHealthSummary(endObs.health),
    security: cloneSecuritySummary(endObs.security),
    entityTotal: endObs.entityTotal,
    snapshotBytes,
    events: sortRecord(acc.events),
    stats: { ...endObs.stats },
    aiStats: { ...endObs.aiStats },
    elapsedMs: Math.round(acc.stepElapsedMs * 10) / 10,
    msPerTick: roundTo(acc.stepElapsedMs / TOWN_TICKS_PER_DAY, 3),
  };
}

function snapshotWorld(world: World): { bytes: number; ms: number } {
  const started = performance.now();
  const snapshot = serializeWorld(world, { worldId: TOWN_SIM_WORLD_ID, gameId: "town" });
  const ms = performance.now() - started;
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  return { bytes, ms };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function assertIntOption(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `runTownSim: ${name} must be an integer in ${min}..${max}, got ${String(value)}`,
    );
  }
  return value;
}

export function runTownSim(options: TownSimOptions = {}): TownSimRunResult {
  const days = assertIntOption(
    "days",
    options.days ?? DEFAULT_TOWN_SIM_DAYS,
    1,
    MAX_SIM_DAYS,
  );
  const residents = assertIntOption(
    "residents",
    options.residents ?? DEFAULT_RESIDENT_COUNT,
    1,
    MAX_RESIDENT_COUNT,
  );
  const wildlife = assertIntOption(
    "wildlife",
    options.wildlife ?? DEFAULT_WILDLIFE_COUNT,
    0,
    MAX_WILDLIFE_COUNT,
  );
  const domestic = assertIntOption(
    "domestic",
    options.domestic ?? DEFAULT_DOMESTIC_COUNT,
    0,
    MAX_DOMESTIC_COUNT,
  );
  const seed = options.seed ?? DEFAULT_TOWN_SEED;
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new Error(
      `runTownSim: seed must be a non-negative safe integer, got ${String(seed)}`,
    );
  }
  const sampleEvery = assertIntOption(
    "sampleEvery",
    options.sampleEvery ?? DEFAULT_SAMPLE_EVERY_TICKS,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const recordPath = options.recordPath;
  if (recordPath !== undefined) {
    if (typeof recordPath !== "string" || recordPath.length === 0 || recordPath.includes("\0")) {
      throw new Error("runTownSim: recordPath must be a non-empty path string");
    }
  }

  const map = generateTownMap(seed);
  const mutationRate = options.mutationRate ?? DEFAULT_TOWN_MUTATION_RATE;
  if (!Number.isFinite(mutationRate) || mutationRate < 0 || mutationRate > 1) {
    throw new Error(`runTownSim: mutationRate must be a finite number in 0..1, got ${String(mutationRate)}`);
  }
  const game = createTownGame({
    seed,
    residentCount: residents,
    wildlifeCount: wildlife,
    domesticCount: domestic,
    mutationRate,
  });
  const server = new WorldServer({
    game,
    worldId: TOWN_SIM_WORLD_ID,
    tickRate: DEFAULT_TOWN_SIM_TICK_RATE,
    // The observer needs global state + own entity + events, not spatial entity
    // replication; radius 0 keeps per-tick observer frames tiny.
    viewRadius: 0,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0];
  if (worldEid === undefined) throw new Error("runTownSim: town world singleton missing");

  const baseSpecies = {
    ...allocateSpeciesCounts(wildlife, WILDLIFE_SPECIES),
    ...allocateSpeciesCounts(domestic, DOMESTIC_SPECIES),
  };
  const speciesCaps: Record<string, number> = {};
  for (const [species, base] of Object.entries(baseSpecies)) {
    speciesCaps[species] = Math.max(2, Math.ceil(base * 1.35));
  }
  const totalInitial = wildlife + domestic;
  const expected: SimExpectations = {
    initialResidents: residents,
    residentCap: Math.max(20, residents, Math.round(residents * 1.35)),
    wildlife,
    domestic,
    baseSpecies,
    speciesCaps,
    animalCap: totalInitial <= 0 ? 0 : Math.max(20, Math.round(totalInitial * 1.35)),
  };
  const invariants: InvariantCounters = {
    samples: 0,
    missingTransforms: 0,
    outOfBounds: 0,
    unwalkableResidents: 0,
    unwalkableAnimals: 0,
    invalidNeeds: 0,
    residentCountMismatch: 0,
    speciesOverBase: 0,
    animalCountOverBase: 0,
    invalidGenomes: 0,
    invalidLifecycles: 0,
    invalidForage: 0,
    invalidEcology: 0,
    residentCountOverCap: 0,
    invalidResidentLifecycles: 0,
    invalidMemory: 0,
    memoryOverCapacity: 0,
    invalidRelationships: 0,
    relationshipOverCapacity: 0,
    relationshipsWithDeadEdges: 0,
    invalidSkills: 0,
    invalidEconomy: 0,
    invalidCrops: 0,
    invalidInteriors: 0,
    homeOverCapacity: 0,
    visitorsIndoorInvalid: 0,
    invalidInteraction: 0,
    invalidHazards: 0,
    invalidHealth: 0,
    invalidSecurity: 0,
  };

  const eventCounts = emptyEventCounts();
  let currentDayEvents: TownEventCounts | null = null;
  const joinInfo: TownSimObserverInfo = {
    participantKey: OBSERVER_PARTICIPANT_KEY,
    visitorEntityId: null,
    mapSeen: false,
    contentSeen: false,
    mapBytes: 0,
    contentBytes: 0,
  };
  const observerConn: ClientConnection = {
    id: OBSERVER_CONNECTION_ID,
    send(raw: string): void {
      let message: {
        type?: unknown;
        events?: Array<{ name?: unknown; payload?: unknown }>;
      };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        return;
      }
      if (message.type !== "state" || !Array.isArray(message.events)) return;
      for (const ev of message.events) {
        const name = typeof ev.name === "string" ? ev.name : "unknown";
        if (name === "map") {
          joinInfo.mapSeen = true;
          joinInfo.mapBytes = Buffer.byteLength(JSON.stringify(ev.payload ?? null), "utf8");
          continue;
        }
        if (name === "content") {
          joinInfo.contentSeen = true;
          joinInfo.contentBytes = Buffer.byteLength(JSON.stringify(ev.payload ?? null), "utf8");
          continue;
        }
        if (name === "mapDelta") {
          if (ev.payload !== null && typeof ev.payload === "object") {
            applyTownMapDelta(map, ev.payload as Parameters<typeof applyTownMapDelta>[1]);
            if (writer !== undefined) {
              const eventTick = world.tick;
              const eventClock = clockForTick(eventTick);
              writer.write({
                type: "event",
                tick: eventTick,
                day: eventClock.day,
                minuteOfDay: eventClock.minuteOfDay,
                timeOfDay: formatTimeOfDay(eventClock.minuteOfDay),
                name: "mapDelta",
                kind: "construction",
                category: "construction",
                text: "地图更新",
                data: ev.payload,
              });
            }
          }
          continue;
        }
        let key = name;
        if (name === "town-event") {
          const payload = ev.payload;
          const kind =
            payload !== null &&
            typeof payload === "object" &&
            typeof (payload as { kind?: unknown }).kind === "string"
              ? (payload as { kind: string }).kind
              : "unknown";
          key = `town-event.${kind}`;
        }
        eventCounts[key] = (eventCounts[key] ?? 0) + 1;
        if (currentDayEvents !== null) {
          currentDayEvents[key] = (currentDayEvents[key] ?? 0) + 1;
        }
      }
    },
    close(): void {},
  };

  let writer: TownJsonlWriter | undefined;
  let attached = false;
  try {
    // Attach the observer before stepping; onJoin queues map/content and spawns
    // one visitor entity at the plaza (deterministic).
    server.attachConnection(observerConn);
    attached = true;
    server.handleRawMessage(
      observerConn,
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: OBSERVER_PARTICIPANT_KEY,
      }),
    );
    joinInfo.visitorEntityId = world.findByOwnerKey(OBSERVER_PARTICIPANT_KEY) ?? null;

    if (recordPath !== undefined) {
      writer = new TownJsonlWriter(recordPath);
      writer.open();
      const meta: TownTraceMeta = {
        type: "meta",
        version: TOWN_TRACE_VERSION,
        gameId: "town",
        seed,
        config: { residentCount: residents, wildlifeCount: wildlife, domesticCount: domestic },
        tickRate: DEFAULT_TOWN_SIM_TICK_RATE,
        ticksPerDay: TOWN_TICKS_PER_DAY,
        sampleEveryTicks: sampleEvery,
        recordedAt: Date.now(),
        days,
        map: buildTownMapPayload(map),
      };
      writer.write(meta);
    }

    let ticks = 0;
    let sampleIndex = 0;
    let recordedSamples = 0;
    let lastRecordedTick = -1;
    let stepElapsedTotal = 0;
    const dayMetrics: TownDayMetrics[] = [];

    const writeTraceSample = (obs: Observation): void => {
      if (writer === undefined) return;
      const msPerTick = ticks === 0 ? 0 : stepElapsedTotal / ticks;
      writer.write(buildTownTraceSample(obs, sampleIndex, msPerTick));
      sampleIndex += 1;
      recordedSamples += 1;
      lastRecordedTick = obs.tick;
    };

    // Initial state at tick 0 (day 1 00:00, residents asleep). The observer is
    // already joined, so this is the initial trace sample and the first day-1
    // histogram observation.
    const initialObs = observeWorld(world, map, worldEid, 0, expected, invariants);
    writeTraceSample(initialObs);

    let finalObs: Observation | null = null;
    let lastSnapshotBytes = 0;
    let lastSnapshotMs = 0;

    for (let day = 1; day <= days; day += 1) {
      const acc = createDayAccumulator(day);
      updateAnimalBounds(acc, currentStats(world, worldEid));
      if (day === 1) accumulateObservation(acc, initialObs);
      currentDayEvents = acc.events;

      for (let local = 0; local < TOWN_TICKS_PER_DAY; local += 1) {
        const stepStart = performance.now();
        server.step();
        const stepMs = performance.now() - stepStart;
        stepElapsedTotal += stepMs;
        acc.stepElapsedMs += stepMs;
        ticks += 1;

        updateAnimalBounds(acc, currentStats(world, worldEid));

        if (ticks % sampleEvery === 0) {
          const obs = observeWorld(world, map, worldEid, ticks, expected, invariants);
          accumulateObservation(acc, obs);
          writeTraceSample(obs);
        }
      }

      // Always have an observation at the end-of-day tick for day metrics,
      // even when sampleEvery does not divide the day length.
      if (acc.lastObservation === null || acc.lastObservation.tick !== ticks) {
        const endObs = observeWorld(world, map, worldEid, ticks, expected, invariants);
        accumulateObservation(acc, endObs);
      }
      currentDayEvents = null;
      const endObs = acc.lastObservation!;
      const snap = snapshotWorld(world);
      lastSnapshotBytes = snap.bytes;
      lastSnapshotMs = snap.ms;
      const metrics = finalizeDayMetrics(acc, endObs, day, seed, snap.bytes);
      dayMetrics.push(metrics);
      finalObs = endObs;
      options.onDay?.(metrics);
    }

    // Final trace sample at the run's last tick unless just recorded.
    if (writer !== undefined && lastRecordedTick !== ticks && finalObs !== null) {
      writeTraceSample(finalObs);
    }

    const lastMetrics = dayMetrics[dayMetrics.length - 1]!;
    const finalObservation = finalObs!;
    const aggregateActivities = emptyActivityCounts();
    for (const metrics of dayMetrics) {
      for (const code of ACTIVITY_CODES) {
        aggregateActivities[code] += metrics.activityCounts[code] ?? 0;
      }
    }
    const activitiesSeen = ACTIVITY_CODES.filter((code) => aggregateActivities[code] > 0);
    const minMax = {
      minTotal: Math.min(...dayMetrics.map((m) => m.animals.minTotal)),
      maxTotal: Math.max(...dayMetrics.map((m) => m.animals.maxTotal)),
      minWildlife: Math.min(...dayMetrics.map((m) => m.animals.minWildlife)),
      maxWildlife: Math.max(...dayMetrics.map((m) => m.animals.maxWildlife)),
      minDomestic: Math.min(...dayMetrics.map((m) => m.animals.minDomestic)),
      maxDomestic: Math.max(...dayMetrics.map((m) => m.animals.maxDomestic)),
    };
    const totalEvents = Object.values(eventCounts).reduce((sum, value) => sum + value, 0);
    const invariantReport: TownInvariantReport = {
      ...invariants,
      ok:
        invariants.missingTransforms === 0 &&
        invariants.outOfBounds === 0 &&
        invariants.unwalkableResidents === 0 &&
        invariants.unwalkableAnimals === 0 &&
        invariants.invalidNeeds === 0 &&
        invariants.residentCountMismatch === 0 &&
        invariants.residentCountOverCap === 0 &&
        invariants.invalidResidentLifecycles === 0 &&
        invariants.speciesOverBase === 0 &&
        invariants.animalCountOverBase === 0 &&
        invariants.invalidGenomes === 0 &&
        invariants.invalidLifecycles === 0 &&
        invariants.invalidForage === 0 &&
        invariants.invalidEcology === 0 &&
        invariants.invalidMemory === 0 &&
        invariants.memoryOverCapacity === 0 &&
        invariants.invalidRelationships === 0 &&
        invariants.relationshipOverCapacity === 0 &&
        invariants.relationshipsWithDeadEdges === 0 &&
        invariants.invalidSkills === 0 &&
        invariants.invalidEconomy === 0 &&
        invariants.invalidCrops === 0 &&
        invariants.invalidInteriors === 0 &&
        invariants.homeOverCapacity === 0 &&
        invariants.visitorsIndoorInvalid === 0 &&
        invariants.invalidInteraction === 0 &&
        invariants.invalidHazards === 0 &&
        invariants.invalidHealth === 0 &&
        invariants.invalidSecurity === 0,
    };
    const summary: TownSimSummary = {
      gameId: "town",
      seed,
      config: { residentCount: residents, wildlifeCount: wildlife, domesticCount: domestic },
      days,
      ticksPerDay: TOWN_TICKS_PER_DAY,
      ticks,
      tickRate: DEFAULT_TOWN_SIM_TICK_RATE,
      sampleEveryTicks: sampleEvery,
      elapsedMs: Math.round(stepElapsedTotal),
      msPerTick: roundTo(stepElapsedTotal / ticks, 3),
      snapshotMs: Math.round(lastSnapshotMs),
      snapshotBytes: lastMetrics.snapshotBytes,
      entityTotal: finalObservation.entityTotal,
      entitiesByKind: { ...finalObservation.countsByKind },
      residents: finalObservation.residentsCount,
      animals: cloneAnimalCounts(finalObservation.animals),
      animalsMinMax: minMax,
      forage: cloneForageSummary(finalObservation.forage),
      residentTemperament: cloneTemperamentSummary(finalObservation.residentTemperament),
      residentLifecycle: cloneResidentLifecycle(finalObservation.residentLifecycle),
      society: cloneSocietySummary(finalObservation.society),
      economy: cloneEconomySummary(finalObservation.economy),
      interiors: cloneInteriorSummary(finalObservation.interiors),
      interaction: { ...finalObservation.interaction },
      environment: cloneEnvironmentSummary(finalObservation.environment),
      health: cloneHealthSummary(finalObservation.health),
      security: cloneSecuritySummary(finalObservation.security),
      needs: observationNeedsStats(finalObservation),
      emotions: observationEmotionsStats(finalObservation),
      activityCounts: aggregateActivities,
      activitiesSeen,
      events: sortRecord(eventCounts),
      totalEvents,
      stats: { ...finalObservation.stats },
      invariants: invariantReport,
      observer: { ...joinInfo },
      daysMetrics: dayMetrics,
      ...(recordPath !== undefined ? { tracePath: recordPath, samples: recordedSamples } : {}),
    };

    writer?.close();
    return {
      summary,
      dayMetrics,
      samples: recordedSamples,
      ...(recordPath !== undefined ? { tracePath: recordPath } : {}),
    };
  } finally {
    currentDayEvents = null;
    if (attached) server.detachConnection(observerConn);
    writer?.closeQuietly();
  }
}

// ---------------------------------------------------------------------------
// Human-readable formatting
// ---------------------------------------------------------------------------

export function formatDayLine(metrics: TownDayMetrics): string {
  const activities = ACTIVITY_CODES.filter((code) => metrics.activityCounts[code] > 0)
    .map((code) => `${code}:${metrics.activityCounts[code]}`)
    .join(",");
  const needs = NEED_KEYS.map((key) => `${key}=${metrics.needs.avg[key]}`).join(",");
  const events =
    Object.entries(metrics.events)
      .filter(([, count]) => count > 0)
      .map(([key, count]) => `${key}:${count}`)
      .join(",") || "none";
  const weather = metrics.weatherSequence.join(">");
  const weekday = WEEKDAY_NAMES[metrics.weekday] ?? "?";
  const rl = metrics.residentLifecycle;
  const eco = metrics.economy;
  return (
    `Day ${String(metrics.day).padStart(2)} ${weekday}${metrics.weekend ? "*" : " "}` +
    ` weather=${weather} residents=${metrics.residents}` +
    ` life[child=${rl.ageGroups.child},teen=${rl.ageGroups.teen},adult=${rl.ageGroups.adult},elder=${rl.ageGroups.elder}]` +
    ` gen=${rl.generations.min}..${rl.generations.max}(mean=${rl.generations.mean})` +
    ` hh=${rl.households} couples=${rl.couples} preg=${rl.pregnancies}` +
    ` rb=${metrics.stats.residentBirths} rd=${metrics.stats.residentDeaths} marriages=${metrics.stats.marriages}` +
    ` activities[${activities}] needs(end avg)[${needs}]` +
    ` emotions(obs avg)[${EMOTION_KEYS.map((key) => `${key}=${metrics.observedEmotions.avg[key]}`).join(",")}]` +
    ` brains[bt=${metrics.brainCounts.bt},ai=${metrics.brainCounts.ai}]` +
    ` animals=${metrics.animals.total}(wild=${metrics.animals.wildlife},domestic=${metrics.animals.domestic},range=${metrics.animals.minTotal}..${metrics.animals.maxTotal})` +
    ` ages[j=${metrics.animals.ageClasses.juvenile},a=${metrics.animals.ageClasses.adult},e=${metrics.animals.ageClasses.elder}]` +
    ` gens=${metrics.animals.generations.min}..${metrics.animals.generations.max}(mean=${metrics.animals.generations.mean})` +
    ` forage=${metrics.forage.totalBiomass}/${metrics.forage.totalCapacity}` +
    ` society[mem=${metrics.society.memories.total}(avgImp=${metrics.society.memories.avgImportance}),` +
    `edges=${metrics.society.relationships.edges}(friend=${metrics.society.relationships.friends},rival=${metrics.society.relationships.rivals}),` +
    `skill=${metrics.society.skills.avgRoleSkill}/max${metrics.society.skills.maxLevel}]` +
    ` economy[money=${eco.moneySupply} wallets=${eco.wallets.avg}/${eco.wallets.median}` +
    ` treasury=${eco.accounts.treasury} priceIdx=${eco.priceIndex}` +
    ` meals[h=${metrics.stats.mealsHome},p=${metrics.stats.mealsPurchased},r=${metrics.stats.mealsRelief}]` +
    ` crops[ripe=${eco.crops.ripe},growing=${eco.crops.growing}]` +
    ` goods[harvest=${metrics.stats.cropsHarvested},prod=${metrics.stats.goodsProduced}]` +
    ` trade[in=${metrics.stats.tradeImports},out=${metrics.stats.tradeExports}]]` +
    ` interiors[homes=${metrics.interiors.homes},tiers=1:${metrics.interiors.tiers["1"] ?? 0}/2:${metrics.interiors.tiers["2"] ?? 0}/3:${metrics.interiors.tiers["3"] ?? 0},` +
    `comfort=${metrics.interiors.avgHomeComfort},clean=${metrics.interiors.avgHomeCleanliness},` +
    `furn=${metrics.interiors.furniture.beds}/${metrics.interiors.furniture.tables}/${metrics.interiors.furniture.decor},` +
    `indoor=${metrics.interiors.residentsIndoor}/${metrics.interiors.visitorsIndoor},` +
    `upg=${metrics.stats.homeUpgrades},furnBought=${metrics.stats.furnitureBought},visits=${metrics.stats.interiorVisits}]` +
    ` interaction[visitors=${metrics.interaction.visitors},wallets=${metrics.interaction.visitorWallets},` +
    `inv=${metrics.interaction.inventoryUnits},bonds=${metrics.interaction.bonds},` +
    `quests=${metrics.interaction.activeQuests}/${metrics.interaction.offers},` +
    `talk=${metrics.stats.visitorTalks},trade=${metrics.stats.visitorTrades},gift=${metrics.stats.visitorGifts},` +
    `q=${metrics.stats.visitorQuestsAccepted}/${metrics.stats.visitorQuestsCompleted}]` +
    ` env[season=${metrics.environment.season},day=${metrics.environment.dayOfSeason},` +
    `temp=${metrics.environment.temperature}C(${metrics.environment.temperatureBand}),` +
    `hazard=${metrics.environment.hazard ? `${metrics.environment.hazard.kind}:${metrics.environment.hazard.severity}@${metrics.environment.hazard.startDay}-${metrics.environment.hazard.endDay}` : "none"},` +
    `hazardDays=${metrics.environment.hazardDays}]` +
    ` health[avg=${metrics.health.avgHealth},sick=${metrics.health.sick}(sym=${metrics.health.symptomatic},inc=${metrics.health.incubating}),` +
    `new=${metrics.stats.illnesses},rec=${metrics.stats.recoveries},deaths=${metrics.stats.illnessDeaths},clinic=${metrics.stats.clinicVisits}]` +
    ` security[level=${metrics.security.level},inc=${metrics.stats.incidents},res=${metrics.stats.incidentsResolved},` +
    `prev=${metrics.stats.incidentsPrevented},patrols=${metrics.security.patrols},active=${metrics.security.activeIncident?.kind ?? "none"}]` +
    ` entities=${metrics.entityTotal} snapshot=${metrics.snapshotBytes}B` +
    ` events[${events}] ${metrics.elapsedMs}ms ${metrics.msPerTick}ms/tick`
  );
}

export function formatSummary(summary: TownSimSummary): string {
  const lines: string[] = [];
  lines.push("--- summary ---");
  lines.push(
    `game=town seed=${summary.seed} days=${summary.days} ticks=${summary.ticks}` +
      ` (${summary.ticksPerDay}/day @ ${summary.tickRate}tps) sampleEvery=${summary.sampleEveryTicks}`,
  );
  lines.push(
    `config residents=${summary.config.residentCount} wildlife=${summary.config.wildlifeCount} domestic=${summary.config.domesticCount}`,
  );
  lines.push(
    `perf elapsed=${summary.elapsedMs}ms ms/tick=${summary.msPerTick} snapshot=${summary.snapshotBytes}B (${summary.snapshotMs}ms)`,
  );
  lines.push(
    `entities=${summary.entityTotal} residents=${summary.residents} animals=${summary.animals.total}` +
      ` (wildlife=${summary.animals.wildlife}, domestic=${summary.animals.domestic})` +
      ` range=${summary.animalsMinMax.minTotal}..${summary.animalsMinMax.maxTotal}`,
  );
  lines.push(
    `animals by species: wild[${WILDLIFE_SPECIES.map((s) => `${s}=${summary.animals.wildBySpecies[s] ?? 0}`).join(",")}]` +
      ` domestic[${DOMESTIC_SPECIES.map((s) => `${s}=${summary.animals.domesticBySpecies[s] ?? 0}`).join(",")}]`,
  );
  lines.push(
    `animal ages: juvenile=${summary.animals.ageClasses.juvenile} adult=${summary.animals.ageClasses.adult} elder=${summary.animals.ageClasses.elder}`,
  );
  const rl = summary.residentLifecycle;
  lines.push(
    `residents lifecycle: population=${rl.population} ageGroups[child=${rl.ageGroups.child},teen=${rl.ageGroups.teen},adult=${rl.ageGroups.adult},elder=${rl.ageGroups.elder}]` +
      ` sex[male=${rl.sex.male},female=${rl.sex.female}] households=${rl.households} couples=${rl.couples} pregnancies=${rl.pregnancies}`,
  );
  lines.push(
    `resident generations: min=${rl.generations.min} max=${rl.generations.max} mean=${rl.generations.mean}` +
      ` maxGeneration=${rl.generations.maxGeneration} histogram[${Object.entries(rl.generations.counts)
        .map(([gen, count]) => `${gen}:${count}`)
        .join(",")}]`,
  );
  lines.push(
    `resident occupations: missingWorkerRoles=${rl.missingWorkerRoles.length > 0 ? rl.missingWorkerRoles.join(",") : "none"}`,
  );
  lines.push(
    `resident stats: births=${summary.stats.residentBirths} deaths=${summary.stats.residentDeaths}` +
      ` oldAgeDeaths=${summary.stats.residentOldAgeDeaths} marriages=${summary.stats.marriages}` +
      ` maxGeneration=${summary.stats.residentMaxGeneration}`,
  );
  const soc = summary.society;
  lines.push(
    `society memories: total=${soc.memories.total} avg=${soc.memories.avgPerResident}/${soc.memories.capacity} max=${soc.memories.maxPerResident}` +
      ` avgImportance=${soc.memories.avgImportance} kinds[${Object.entries(soc.memories.kinds).map(([k, v]) => `${k}:${v}`).join(",") || "none"}]` +
      ` recorded=${soc.stats.memoriesRecorded} forgotten=${soc.stats.memoriesForgotten}`,
  );
  lines.push(
    `society relationships: edges=${soc.relationships.edges} avg=${soc.relationships.avgPerResident}/${soc.relationships.maxEdges} max=${soc.relationships.maxPerResident}` +
      ` avgAffection=${soc.relationships.avgAffection} avgTrust=${soc.relationships.avgTrust} avgFamiliarity=${soc.relationships.avgFamiliarity} avgConflict=${soc.relationships.avgConflict}` +
      ` friends=${soc.relationships.friends} closeFriends=${soc.relationships.closeFriends} rivals=${soc.relationships.rivals}` +
      ` formed=${soc.stats.relationshipEdgesFormed} pruned=${soc.stats.relationshipEdgesPruned} friendshipsFormed=${soc.stats.friendshipsFormed} conflicts=${soc.stats.conflicts}`,
  );
  lines.push(
    `society skills: avgRoleSkill=${soc.skills.avgRoleSkill} avgSocial=${soc.skills.avgSocial} avgLearning=${soc.skills.avgLearning} max=${soc.skills.maxLevel} levelUps=${soc.stats.skillLevelUps}` +
      ` top[${soc.skills.topSkills.map((row) => `${row.id}=${row.avg}`).join(",")}]`,
  );
  const eco = summary.economy;
  lines.push(
    `economy money: supply=${eco.moneySupply} total=${eco.totalMoney} initial=${eco.initialMoney} conserved=${eco.conserved}` +
      ` accounts[residents=${eco.accounts.residents},visitors=${eco.accounts.visitors},market=${eco.accounts.market},workplaces=${eco.accounts.workplaces},treasury=${eco.accounts.treasury},external=${eco.accounts.external}]`,
  );
  lines.push(
    `economy wallets: total=${eco.wallets.total} avg=${eco.wallets.avg} median=${eco.wallets.median} min=${eco.wallets.min} max=${eco.wallets.max} zero=${eco.wallets.zero}`,
  );
  lines.push(
    `economy flows: wages=${summary.stats.wagesPaid} taxes=${summary.stats.taxesCollected} subsidies=${summary.stats.subsidiesPaid}` +
      ` relief=${summary.stats.reliefSpent} purchases=${summary.stats.purchases} retailSpent=${summary.stats.retailSpent}` +
      ` meals[home=${summary.stats.mealsHome},purchased=${summary.stats.mealsPurchased},relief=${summary.stats.mealsRelief}]` +
      ` harvest=${summary.stats.cropsHarvested} produced=${summary.stats.goodsProduced} consumed=${summary.stats.goodsConsumed}` +
      ` trade[imports=${summary.stats.tradeImports},exports=${summary.stats.tradeExports}]`,
  );
  lines.push(
    `economy prices: index=${eco.priceIndex} ` +
      GOOD_IDS.map((good) => `${good}=${eco.prices[good]}`).join(" "),
  );
  lines.push(
    `economy stocks: ` +
      GOOD_IDS.map((good) => `${good}=${eco.stocks[good]}`).join(" ") +
      ` householdsFood=${eco.householdsFood}`,
  );
  lines.push(
    `economy crops: plots=${eco.crops.plots} growing=${eco.crops.growing} ripe=${eco.crops.ripe} fallow=${eco.crops.fallow}` +
      ` wheat=${eco.crops.byCrop.wheat} vegetables=${eco.crops.byCrop.vegetables}` +
      ` avgGrowth=${eco.crops.avgGrowth} avgHealth=${eco.crops.avgHealth}`,
  );
  const intr = summary.interiors;
  lines.push(
    `interiors: buildings=${intr.buildings} homes=${intr.homes} public=${intr.publicBuildings}` +
      ` residentsIndoor=${intr.residentsIndoor} (home=${intr.residentsAtHome},public=${intr.residentsInPublic})` +
      ` visitorsIndoor=${intr.visitorsIndoor} occupiedHomes=${intr.occupiedHomes} overcrowdedHomes=${intr.overcrowdedHomes}`,
  );
  lines.push(
    `housing: avgTier=${intr.avgTier} tiers[1=${intr.tiers["1"] ?? 0},2=${intr.tiers["2"] ?? 0},3=${intr.tiers["3"] ?? 0}]` +
      ` homeComfort=${intr.avgHomeComfort} homeCleanliness=${intr.avgHomeCleanliness} homeCondition=${intr.avgHomeCondition}` +
      ` publicComfort=${intr.avgPublicComfort} publicCleanliness=${intr.avgPublicCleanliness} publicCondition=${intr.avgPublicCondition}` +
      ` furniture[beds=${intr.furniture.beds},tables=${intr.furniture.tables},decor=${intr.furniture.decor}]` +
      ` upgrades=${summary.stats.homeUpgrades} furnitureBought=${summary.stats.furnitureBought}` +
      ` cleanings=${summary.stats.homeCleanings} repairs=${summary.stats.homeRepairs} visits=${summary.stats.interiorVisits}`,
  );
  lines.push(
    `interiors services: tavernSeats=${intr.serviceUsage.tavernSeats}/${intr.serviceUsage.tavernSeatCapacity}` +
      ` clinicBeds=${intr.serviceUsage.clinicBeds}/${intr.serviceUsage.clinicBedCapacity}` +
      ` schoolDesks=${intr.serviceUsage.schoolDesks}/${intr.serviceUsage.schoolDeskCapacity}` +
      ` shopCounters=${intr.serviceUsage.shopCounters}/${intr.serviceUsage.shopCounterCapacity}`,
  );
  const inter = summary.interaction;
  lines.push(
    `interaction: visitors=${inter.visitors} visitorWallets=${inter.visitorWallets} inventoryUnits=${inter.inventoryUnits}` +
      ` bonds=${inter.bonds} activeQuests=${inter.activeQuests} offers=${inter.offers}` +
      ` stats[talk=${summary.stats.visitorTalks},trade=${summary.stats.visitorTrades},gift=${summary.stats.visitorGifts},` +
      `questsAccepted=${summary.stats.visitorQuestsAccepted},questsCompleted=${summary.stats.visitorQuestsCompleted},` +
      `coinsSpent=${summary.stats.visitorCoinsSpent},coinsEarned=${summary.stats.visitorCoinsEarned}]`,
  );
  const envSummary = summary.environment;
  lines.push(
    `environment: season=${envSummary.season} year=${envSummary.year} dayOfSeason=${envSummary.dayOfSeason}` +
      ` temperature=${envSummary.temperature}C (${envSummary.temperatureBand})` +
      ` hazard=${envSummary.hazard ? `${envSummary.hazard.kind} severity=${envSummary.hazard.severity} days=${envSummary.hazard.startDay}..${envSummary.hazard.endDay}` : "none"}` +
      ` hazardsStarted=${envSummary.hazardsStarted} hazardDays=${envSummary.hazardDays}`,
  );
  const hs = summary.health;
  lines.push(
    `health: avg=${hs.avgHealth} min=${hs.minHealth} max=${hs.maxHealth} immunity=${hs.avgImmunity}` +
      ` sick=${hs.sick} symptomatic=${hs.symptomatic} incubating=${hs.incubating}` +
      ` illnesses=${hs.illnesses} recoveries=${hs.recoveries} illnessDeaths=${hs.illnessDeaths} clinicVisits=${hs.clinicVisits}`,
  );
  const sec = summary.security;
  lines.push(
    `security: level=${sec.level} incidents=${sec.incidents} resolved=${sec.resolved} prevented=${sec.prevented}` +
      ` patrols=${sec.patrols} lastIncidentDay=${sec.lastIncidentDay}` +
      ` active=${sec.activeIncident ? `${sec.activeIncident.kind}@${sec.activeIncident.placeId}` : "none"}` +
      ` last=${sec.lastIncident ? `${sec.lastIncident.kind}@${sec.lastIncident.placeId}:${sec.lastIncident.status}` : "none"}`,
  );
  lines.push(
    `animal generations: min=${summary.animals.generations.min} max=${summary.animals.generations.max}` +
      ` mean=${summary.animals.generations.mean} maxGeneration=${summary.animals.generations.maxGeneration}` +
      ` histogram[${Object.entries(summary.animals.generations.counts)
        .map(([gen, count]) => `${gen}:${count}`)
        .join(",")}]`,
  );
  lines.push(
    `forage: biomass=${summary.forage.totalBiomass}/${summary.forage.totalCapacity} ` +
      FORAGE_BIOMES.map(
        (biome) => `${biome}=${summary.forage.pools[biome].biomass}/${summary.forage.pools[biome].capacity}`,
      ).join(","),
  );
  lines.push(
    `phenotypes (avg): ${ANIMAL_GENE_LOCI.map(
      (locus) => `${locus}=${summary.animals.phenotypes.overall[locus].avg}`,
    ).join(" ")}`,
  );
  lines.push(
    `temperament (avg): ${RESIDENT_GENE_LOCI.map(
      (locus) => `${locus}=${summary.residentTemperament.avg[locus]}`,
    ).join(" ")}`,
  );
  lines.push(`activities seen: ${summary.activitiesSeen.join(",") || "none"}`);
  // (emotion line printed after needs below)
  lines.push(
    `needs (final avg/min/max): ${NEED_KEYS.map(
      (key) =>
        `${key}=${summary.needs.avg[key]}/${summary.needs.min[key]}/${summary.needs.max[key]}`,
    ).join(" ")}`,
  );
  lines.push(
    `emotions (final avg/min/max): ${EMOTION_KEYS.map(
      (key) =>
        `${key}=${summary.emotions.avg[key]}/${summary.emotions.min[key]}/${summary.emotions.max[key]}`,
    ).join(" ")}`,
  );
  const events =
    Object.entries(summary.events)
      .filter(([, count]) => count > 0)
      .map(([key, count]) => `${key}:${count}`)
      .join(", ") || "none";
  lines.push(`events: ${events} (total ${summary.totalEvents})`);
  const inv = summary.invariants;
  lines.push(
    `invariants: ok=${inv.ok} samples=${inv.samples} missingTransforms=${inv.missingTransforms}` +
      ` outOfBounds=${inv.outOfBounds} unwalkableResidents=${inv.unwalkableResidents}` +
      ` unwalkableAnimals=${inv.unwalkableAnimals} invalidNeeds=${inv.invalidNeeds}` +
      ` residentCountMismatch=${inv.residentCountMismatch}` +
      ` residentCountOverCap=${inv.residentCountOverCap}` +
      ` invalidResidentLifecycles=${inv.invalidResidentLifecycles}` +
      ` speciesOverBase=${inv.speciesOverBase} animalCountOverBase=${inv.animalCountOverBase}` +
      ` invalidGenomes=${inv.invalidGenomes} invalidLifecycles=${inv.invalidLifecycles}` +
      ` invalidForage=${inv.invalidForage} invalidEcology=${inv.invalidEcology}` +
      ` invalidMemory=${inv.invalidMemory} memoryOverCapacity=${inv.memoryOverCapacity}` +
      ` invalidRelationships=${inv.invalidRelationships} relationshipOverCapacity=${inv.relationshipOverCapacity}` +
      ` relationshipsWithDeadEdges=${inv.relationshipsWithDeadEdges} invalidSkills=${inv.invalidSkills}` +
      ` invalidEconomy=${inv.invalidEconomy} invalidCrops=${inv.invalidCrops}` +
      ` invalidInteriors=${inv.invalidInteriors} homeOverCapacity=${inv.homeOverCapacity}` +
      ` visitorsIndoorInvalid=${inv.visitorsIndoorInvalid} invalidInteraction=${inv.invalidInteraction}` +
      ` invalidHazards=${inv.invalidHazards} invalidHealth=${inv.invalidHealth}` +
      ` invalidSecurity=${inv.invalidSecurity}`,
  );
  lines.push(
    `observer: participant=${summary.observer.participantKey}` +
      ` visitorEntity=${summary.observer.visitorEntityId ?? "none"}` +
      ` map=${summary.observer.mapSeen ? `${summary.observer.mapBytes}B` : "missing"}` +
      ` content=${summary.observer.contentSeen ? `${summary.observer.contentBytes}B` : "missing"}`,
  );
  if (summary.tracePath !== undefined) {
    lines.push(`trace: ${summary.tracePath} samples=${summary.samples ?? 0}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function main(): void {
  const parsed = parseTownSimArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    console.error(usage());
    process.exit(2);
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }

  let result: TownSimRunResult;
  try {
    result = runTownSim({
      days: parsed.days,
      residents: parsed.residents,
      wildlife: parsed.wildlife,
      domestic: parsed.domestic,
      seed: parsed.seed,
      sampleEvery: parsed.sampleEvery,
      ...(parsed.recordPath !== undefined ? { recordPath: parsed.recordPath } : {}),
      ...(parsed.quiet || parsed.json
        ? {}
        : {
            onDay: (metrics: TownDayMetrics) => {
              console.log(formatDayLine(metrics));
            },
          }),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (parsed.json) {
    console.log(JSON.stringify(result.summary));
  } else {
    console.log(formatSummary(result.summary));
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && resolve(entryPath) === fileURLToPath(import.meta.url)) {
  main();
}
