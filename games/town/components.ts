/**
 * Code-first ECS components for the town game.
 *
 * Persistent/replicated components are plain JSON data. Transient server-only
 * state (paths, runtime budgets, motion scratch, visitor intent, AI stats) is
 * `persist: false` so snapshots stay clean and restore resets them safely.
 */
import { defineComponent } from "../../src/core/component.js";
import type {
  ActivityCode,
  AgeGroup,
  AiAction,
  AnimalActivityCycle,
  AnimalBehavior,
  AnimalBiomePreference,
  AnimalRestPreference,
  AnimalSpecies,
  AnimalGeneLocus,
  CropKind,
  CropStage,
  GoodId,
  ResidentGeneLocus,
  AnimalSex,
  DiploidPair,
  ForageBiome,
  BrainMode,
  GoalCode,
  MealVenue,
  MemoryKind,
  QuestTemplateId,
  ResidentRole,
  ResidentSex,
  ResidentTrait,
  SkillId,
  TownPhase,
  WeatherKind,
  HazardKind,
  HazardSeverity,
  IllnessKind,
  IncidentKind,
  Season,
  TemperatureBand,
} from "./content.js";

export interface ResidentInfoComponent {
  id: string;
  name: string;
  role: ResidentRole;
  ageGroup: AgeGroup;
  homeId: string;
  workplaceId: string | null;
  household: number;
}

export interface ResidentStateComponent {
  activity: ActivityCode;
  goal: GoalCode;
  placeId: string | null;
  brain: BrainMode;
  indoor: boolean;
}

export interface ResidentNeedsComponent {
  hunger: number;
  thirst: number;
  energy: number;
  social: number;
  hygiene: number;
}

export interface ResidentDirectiveComponent {
  action: AiAction;
  target: string | null;
  reason: string;
  issuedTick: number;
  untilTick: number;
}

export interface ResidentPreferencesComponent {
  /** Favorite social venue id (one of the social place pool). */
  favoriteSocialPlace: string;
  /** Favorite leisure place id (one of the leisure place pool). */
  favoriteLeisurePlace: string;
  favoriteMealVenue: MealVenue;
  favoriteWeather: WeatherKind;
  trait: ResidentTrait;
  /** 2-4 other resident ids this resident likes spending time with (directed affinity). */
  friends: string[];
  /** Scales emotional appraisal deltas (0.65..1.35). */
  emotionalSensitivity: number;
}

export interface ResidentMotionComponent {
  wakeOffset: number;
  bedOffset: number;
  shiftOffset: number;
  path: number[];
  pathPos: number;
  destTile: number | null;
  destKey: string | null;
  busyUntilTick: number;
  busyAction: ActivityCode | null;
  accHunger: number;
  accThirst: number;
  accEnergy: number;
  accSocial: number;
  accHygiene: number;
  lastBreakfastDay: number;
  lastLunchDay: number;
  lastDinnerDay: number;
  lastShopDay: number;
  lastRestTick: number;
  lastSocialEventTick: number;
  lastShelterEventTick: number;
  /** Day number of the last completed wash (morning or urgent). */
  lastWashDay: number;
  /** Fractional emotion accumulators (transient; persisted values are integer 0..100). */
  emotionAcc: EmotionsComponent;
  /** Key of the AI directive effect already applied (e.g. "tick:eat"). */
  aiAppliedKey: string | null;
  /** Fractional skill-practice accumulators (transient; persisted values are integers). */
  skillAcc: Partial<Record<SkillId, number>>;
  /** Fractional work ticks accrued since the last economy flush (transient). */
  economyWorkAcc: number;
  /** Current travel gait (transient): walking normally, running when late/urgent/sheltering. */
  gait?: "walk" | "run";
}

export interface VisitorInfoComponent {
  name: string;
}

/** Persisted/replicated indoor state for a visitor (present only while inside a building). */
export interface VisitorIndoorComponent {
  buildingId: string;
  enteredTick: number;
}

export interface VisitorIntentComponent {
  dx: number;
  dy: number;
  /** When true the visitor runs (Shift); otherwise walks. */
  run?: boolean;
}

/** Persisted/replicated visitor wallet, inventory, standing and interaction totals. */
export interface VisitorProfileComponent {
  /** Integer coins >= 0 (funded once from TownEconomy.externalBalance on first join). */
  wallet: number;
  /** Bounded goods inventory (max 24 total units, max 9 per stack; positive integers only). */
  inventory: Partial<Record<GoodId, number>>;
  /** Town standing/reputation 0..100 (talks, gifts, quests). */
  standing: number;
  /** Cumulative trade sale proceeds + quest rewards (coins). */
  totalEarned: number;
  /** Cumulative purchase spending (coins). */
  totalSpent: number;
  /** Successful dialogue interactions. */
  talks: number;
  /** Successful buy/sell trade actions. */
  trades: number;
  /** Successful gift actions. */
  gifts: number;
  /** Turned-in quests. */
  questsCompleted: number;
}

/** One bounded directed visitor bond from a resident's point of view. */
export interface VisitorBondEdge {
  visitorKey: string;
  familiarity: number;
  trust: number;
  affection: number;
  /** Number of successful gift actions received from this visitor. */
  gifts: number;
  talkCount: number;
  lastTick: number;
}

/** Persisted/replicated bounded visitor bond map per resident (max 8 edges, lazy-created). */
export interface ResidentVisitorBondsComponent {
  edges: VisitorBondEdge[];
  lastDecayDay: number;
}

export interface QuestOffer {
  id: string;
  templateId: QuestTemplateId;
  giverId: string;
  giverName: string;
  title: string;
  description: string;
  target: number;
  goodId?: GoodId;
  rewardCoins: number;
  rewardStanding: number;
  day: number;
}

export interface ActiveVisitorQuest extends QuestOffer {
  progress: number;
  /** Distinct resident ids / building ids collected for set-based objectives. */
  progressIds: string[];
  acceptedDay: number;
  acceptedTick: number;
}

/** Persisted/replicated visitor quest board offers and active quests. */
export interface VisitorQuestsComponent {
  /** Day the current offers were generated for (0 = not generated). */
  offersDay: number;
  offers: QuestOffer[];
  /** Max 3 active quests. */
  active: ActiveVisitorQuest[];
  completedCount: number;
}

/** Physical timed actions available through the shared work adjudicator. */
export type WorkActionId = "forage" | "fish";

/** Stable completion/rejection codes recorded in `TownWork.lastAction` and work events. */
export type WorkResultCode =
  | "ok"
  | "depleted"
  | "hands_full"
  | "moved"
  | "out_of_range"
  | "unsafe"
  | "cancelled"
  | "offline"
  | "busy"
  | "not_working"
  | "not_here"
  | "not_visitor"
  | "dead"
  | "invalid_action";

/** One action currently occupying a timed work slot. Never reserves resources. */
export interface WorkTaskComponent {
  action: WorkActionId;
  startedTick: number;
  endsTick: number;
  targetTile: number;
  /** Forage biome at targetTile (forage only; revalidated on completion). */
  biome?: ForageBiome;
  /** Actor position when the action started; any real movement interrupts it. */
  originX: number;
  originY: number;
}

/** Water/breath exposure shared by residents, visitors and animals. */
export interface TownExposureComponent {
  /** Wetness 0..100 (rises while wading/swimming, dries on dry ground). */
  wet: number;
  /** Breath/oxygen 0..100 (drops in deep water >20, recovers in shallow/dry). */
  air: number;
  /** False after drowning; dead actors cannot move or act. */
  alive: boolean;
  /** Depth of the local root cell last sampled (0..40). */
  depth: number;
  /** Cause when alive is false. */
  cause?: "drowning";
}

/** Last finished/aborted timed action for an actor. */
export interface WorkOutcomeComponent {
  action: WorkActionId | "cancel";
  tick: number;
  code: WorkResultCode;
  targetTile?: number;
  goodId?: GoodId;
  qty?: number;
}

/**
 * Persisted, replicated timed-action state attached lazily to actors (visitors
 * now; available to any entity using the shared adjudicator). `startedTick` /
 * `endsTick` are absolute world ticks; clients derive progress from world tick.
 */
export interface TownWorkComponent {
  working: WorkTaskComponent | null;
  lastAction: WorkOutcomeComponent | null;
  completed: number;
  failed: number;
  cancelled: number;
}

/** Transient per-visitor interaction cooldowns (never persisted/replicated). */
export interface VisitorInteractionRuntimeComponent {
  lastTalkTick: number;
  lastTradeTick: number;
  lastQuestTick: number;
  /** Last talk tick per resident id (bounded to 16 most recent entries). */
  talkCooldownByResident: Record<string, number>;
}

/** Dynamic furniture counts for one home (beds/tables/decor). */
export interface HomeFurnitureComponentState {
  beds: number;
  tables: number;
  decor: number;
}

/** Sparse dynamic interior state (static rooms/capacities/access live in content.ts). */
export interface InteriorStateComponent {
  cleanliness: number;
  condition: number;
  comfort: number;
  /** Home tier 1..3; 0 for public/staff buildings. */
  tier: number;
  /** Present for homes only. */
  furniture?: HomeFurnitureComponentState;
  lastUpgradeDay?: number;
  lastCleanDay?: number;
  lastRepairDay?: number;
}

/** Persisted/replicated world singleton with dynamic interior state for all buildings. */
export interface TownInteriorsComponent {
  /** Last simulated day whose daily interiors pass completed. */
  lastDailyDay: number;
  buildings: Record<string, InteriorStateComponent>;
}

/** One active construction site (currently only `house` / final home-* id). */
export interface ConstructionSite {
  /** Stable final building/place/interior id assigned at start (e.g. home-19). */
  id: string;
  kind: "house";
  name: string;
  zh: string;
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
  startedDay: number;
  laborRequired: number;
  laborDone: number;
  builderIds: string[];
  laborCoins: number;
  materialCoins: number;
  timberCost: number;
}

/** One completed dynamically constructed structure (persists final map/home identity). */
export interface CompletedStructure {
  id: string;
  kind: "house";
  type: "home";
  name: string;
  zh: string;
  x: number;
  y: number;
  w: number;
  h: number;
  door: { x: number; y: number };
  completedDay: number;
}

/** Persisted/replicated world singleton for NPC-driven construction. */
export interface TownConstructionComponent {
  nextHomeNumber: number;
  lastDemandDay: number;
  lastStartDay: number;
  totalStarted: number;
  totalCompleted: number;
  sites: ConstructionSite[];
  completed: CompletedStructure[];
}

export interface AnimalInfoComponent {
  species: AnimalSpecies;
  wild: boolean;
  homeId: string;
  ownerResidentId: string | null;
}

export interface AnimalStateComponent {
  behavior: AnimalBehavior;
}

export interface AnimalPreferencesComponent {
  favoriteBiome: AnimalBiomePreference;
  favoriteRest: AnimalRestPreference;
  /** Predator prey preference (one of the species' prey); null for non-predators. */
  favoritePrey: AnimalSpecies | null;
  /** 0..100: high values seek group/buddy company, low values prefer solitude. */
  sociability: number;
  /** Preferred companion group key (same species + group); drives herding/attraction. */
  buddyGroup: string;
  favoriteWeather: WeatherKind;
  activityCycle: AnimalActivityCycle;
  /** Scales emotional appraisal deltas (0.65..1.35). */
  emotionalSensitivity: number;
}

export type AnimalGenomeLoci = Record<AnimalGeneLocus, DiploidPair>;
export type ResidentGenomeLoci = Record<ResidentGeneLocus, DiploidPair>;

/** Persisted, replicated diploid genome for every animal (all 11 species). */
export interface AnimalGenomeComponent {
  species: AnimalSpecies;
  /** Founders are generation 0; offspring are max(parent generations) + 1. */
  generation: number;
  /** Maternal lineage id inherited from the mother; founders get deterministic ids. */
  lineageId: string;
  /** [motherEntityId, fatherEntityId] or null for founders (immutable). */
  parentIds: [number | null, number | null];
  birthTick: number;
  loci: AnimalGenomeLoci;
}

/** Saved paternal genetic material for a pregnancy (survives father death/restore). */
export interface AnimalPregnancyComponent {
  dueTick: number;
  conceivedTick: number;
  sireId: number | null;
  sireGeneration: number;
  sireLoci: AnimalGenomeLoci;
  litterSize: number;
}

/** Persisted, replicated animal lifecycle/vitals state. */
export interface AnimalLifecycleComponent {
  sex: AnimalSex;
  ageTicks: number;
  maturityTicks: number;
  lifespanTicks: number;
  /** 0..100 satiety (forage/hunt/pet feeding restores; metabolism drains). */
  satiety: number;
  /** Mating cooldown; females also cannot conceive while pregnant. */
  reproductionCooldownUntilTick: number;
  pregnancy: AnimalPregnancyComponent | null;
  /** Consecutive ticks at zero satiety (death at STARVATION_DEATH_TICKS). */
  starveTicks: number;
  /** Last day the household provisioned a pet (dog/cat). */
  lastFedDay: number;
}

/** Persisted, replicated heritable temperament genome for residents. */
export interface ResidentGenomeComponent {
  generation: number;
  lineageId: string;
  parentIds: [number | null, number | null];
  birthTick: number;
  loci: ResidentGenomeLoci;
}

/** Saved paternal material for a human pregnancy (survives father death/restore). */
export interface HumanPregnancyComponent {
  dueTick: number;
  conceivedTick: number;
  /** Father's resident id (stable family key). */
  fatherId: string;
  /** Father's entity id at conception (written into the child's genome parentIds). */
  fatherEntityId: number | null;
  /** Father's full name at conception (used for the child's surname). */
  fatherName: string;
  /** Deep-cloned paternal genome (generation/lineage/loci) saved at conception. */
  fatherGenome: ResidentGenomeComponent;
  /** 1 for singleton, 2 for rare twins. */
  litterSize: number;
}

/** Persisted, replicated human lifecycle state (aging, stage, lifespan, pregnancy). */
export interface ResidentLifecycleComponent {
  sex: ResidentSex;
  /** Accumulated age in ticks (advanced by TOWN_TICKS_PER_DAY at daily lifecycle). */
  ageTicks: number;
  /** Derived age stage; synchronized when aging/stage thresholds are processed. */
  lifeStage: AgeGroup;
  /** Individual lifespan in ticks derived from genome/metabolism/config. */
  lifespanTicks: number;
  /** Active pregnancy (females only) or null. */
  pregnancy: HumanPregnancyComponent | null;
  /** Tick before which this resident cannot conceive again. */
  reproductionCooldownUntilTick: number;
}

/** Persisted, replicated resident family/household links (resident ids, not entity ids). */
export interface ResidentFamilyComponent {
  spouseId: string | null;
  marriageTick: number | null;
  /** True after a spouse dies until/unless the resident remarries. */
  widowed: boolean;
  /** Active courtship partner resident id (null when single/not courting). */
  courtshipPartnerId: string | null;
  /** Tick courtship began (for deterministic courtship duration). */
  courtshipStartTick: number | null;
  parentIds: string[];
  childrenIds: string[];
  /** Current home building id (kept in sync with ResidentInfo.homeId). */
  homeId: string;
}

/** One episodic memory (plain JSON, bounded per resident). */
export interface MemoryRecord {
  /** Absolute world tick when the memory was recorded/last consolidated. */
  tick: number;
  kind: MemoryKind;
  /** Salience 1..100; decays daily and drives retention. */
  importance: number;
  /** Emotional valence -100..100 (positive pleasant, negative unpleasant). */
  valence: number;
  placeId?: string;
  residentIds?: string[];
  /** Optional short derived/recorded text for major events (<=80 chars). */
  summary?: string;
}

/** Persisted, replicated bounded episodic memory store per resident. */
export interface ResidentMemoryComponent {
  memories: MemoryRecord[];
  /** Last simulated day whose daily consolidation/decay ran. */
  lastDecayDay: number;
}

/** One directed relationship edge to another resident (id, not entity id). */
export interface RelationshipEdge {
  id: string;
  /** 0..100 how well the two residents know each other. */
  familiarity: number;
  /** 0..100 trust; drops with conflict, rises with positive/helpful contact. */
  trust: number;
  /** 0..100 affection/attitude; drives friendship classification. */
  affection: number;
  /** 0..100 resentment/conflict; >=35 classifies as rival. */
  conflict: number;
  /** Simulated day of last meaningful contact (for decay). */
  lastContactDay: number;
}

/** Persisted, replicated bounded relationship map per resident (max 24 edges). */
export interface ResidentRelationshipsComponent {
  edges: RelationshipEdge[];
  /** Last simulated day whose daily decay/co-working pass ran. */
  lastDecayDay: number;
}

/** Persisted, replicated skill levels (0..100) and progress (hundredths 0..99). */
export interface ResidentSkillsComponent {
  levels: Partial<Record<SkillId, number>>;
  progress: Partial<Record<SkillId, number>>;
}

/** Persisted, replicated per-resident wallet and work attendance (economy). */
export interface ResidentEconomyComponent {
  /** Integer coins, always >= 0. */
  wallet: number;
  /** Work ticks accumulated for the current day (reset at daily settlement). */
  workTicksToday: number;
  /** Cumulative net earnings (coins, integer). */
  totalEarned: number;
  /** Cumulative spending on meals/groceries/luxuries (coins, integer). */
  totalSpent: number;
}

/** Persisted, replicated one farmland crop plot (compact client overlay state). */
export interface CropPlot {
  id: number;
  /** Tile coordinates of the farmland tile. */
  x: number;
  y: number;
  crop: CropKind | null;
  stage: CropStage;
  /** Growth progress 0..100 (starts at 0 when planted, ripe at 100). */
  growth: number;
  /** Soil/crop health 0..100 (storms reduce, fair weather recovers). */
  health: number;
}

/** Persisted, replicated town crop field state (world singleton). */
export interface TownCropsComponent {
  /** Last simulated day whose growth/harvest pass completed. */
  lastGrowthDay: number;
  plots: CropPlot[];
}

/** Persisted, replicated stock/cash state for one workplace. */
export interface WorkplaceEconomyState {
  /** Account balance in integer coins (>= 0). */
  cash: number;
  stock: Partial<Record<GoodId, number>>;
}

/** Persisted, replicated household shared pantry (keyed by homeId). */
export interface HouseholdPantryState {
  stock: Partial<Record<GoodId, number>>;
}

/** Persisted, replicated town economy singleton (accounts, stocks, prices). */
export interface TownEconomyComponent {
  /** Last settled simulated day (daily wages/crops/production/restock run at day change). */
  lastSettledDay: number;
  /** Total money in town + external counterparty balance at creation (conservation constant). */
  initialMoney: number;
  /** Town treasury account (taxes, subsidies, public wages, relief). */
  treasury: number;
  /** Signed external counterparty balance (town money + this stays constant under trade). */
  externalBalance: number;
  /** Central market warehouse/retail account. */
  market: WorkplaceEconomyState;
  /** Private workplace accounts/stocks (keyed by workplace place id). */
  workplaces: Record<string, WorkplaceEconomyState>;
  /** Household shared pantries keyed by homeId. */
  households: Record<string, HouseholdPantryState>;
  /** Current integer retail/reference prices per good. */
  prices: Record<GoodId, number>;
  /** Living-population scale used for stock targets/imports (clamped 0.25..4). */
  populationScale: number;
}

/** Persisted, replicated global demography bookkeeping (world singleton). */
export interface TownDemographyComponent {
  /** Next resident number for births (`rNN`); rstarts at residentCount + 1. */
  nextResidentNumber: number;
  /** Last day whose daily lifecycle processing completed (0 = never). */
  lastLifecycleDay: number;
}

export interface ForagePoolComponent {
  biomass: number;
  capacity: number;
}

/** Persisted server-only static world metadata (seed for deterministic map regeneration). */
export interface TownWorldMetaComponent {
  seed: number;
}

/** Persisted global forage/ecology pools per biome (summary derived from TownEcology). */
export interface TownForageComponent {
  lastRegrowthDay: number;
  biomes: Record<ForageBiome, ForagePoolComponent>;
}

/**
 * Persisted local ecology state at 2x2-tile root-cell resolution (64x64 cells)
 * plus one rooted plant patch per map tile (128x128):
 * - soilWater / soilNutrients / litter / fungi / depth: 4096 numbers each
 *   (soil nutrient/litter/fungi values are nutrient-index units, 0..100;
 *   depth is 0..40 risk units for the hydrology phase).
 * - plantBiomass: 16384 numbers, standing biomass per tile (forage tiles only;
 *   capacity is FORAGE_BIOME_DENSITY of that tile's biome).
 * - counters track gross turnover for observability/tests.
 * Plain JSON number arrays: replication is disabled because clients use the
 * TownForage summary and ecology events/probes instead of the full grid.
 */
export interface TownEcologyComponent {
  lastDay: number;
  soilWater: number[];
  soilNutrients: number[];
  litter: number[];
  fungi: number[];
  depth: number[];
  plantBiomass: number[];
  plantBirths: number;
  plantDeaths: number;
  decomposed: number;
  grazed: number;
}

/** Shared basic-emotion state for every creature (residents and animals), integers 0..100. */
export interface EmotionsComponent {
  fear: number;
  joy: number;
  anger: number;
  sadness: number;
  disgust: number;
}

export interface AnimalMotionComponent {
  homeTile: number;
  path: number[];
  pathPos: number;
  destTile: number | null;
  destKey: string | null;
  nextDecisionTick: number;
  huntReadyTick: number;
  fleeUntilTick: number;
  nextFleeCheckTick: number;
  nextHuntCheckTick: number;
  targetEid: number | null;
  targetTile: number | null;
  repathTick: number;
  lastHuntDay: number;
  busyUntilTick: number;
  /** Tick before which the animal should not rerun live-forage search (transient backoff). */
  nextForageSearchTick?: number;
  /** Fractional emotion accumulators (transient). */
  emotionAcc: EmotionsComponent;
}

export interface TownClockComponent {
  day: number;
  minuteOfDay: number;
  phase: TownPhase;
  weekday: number;
}

export interface TownWeatherComponent {
  kind: WeatherKind;
}

/** One active seasonal hazard window (persisted in TownHazards). */
export interface ActiveHazard {
  kind: HazardKind;
  severity: HazardSeverity;
  /** 1-based simulated day the hazard starts. */
  startDay: number;
  /** Last simulated day the hazard is active (inclusive). */
  endDay: number;
}

/** Persisted/replicated season, temperature band and active hazard singleton. */
export interface TownHazardsComponent {
  season: Season;
  year: number;
  /** 1-based day inside the 8-day season. */
  dayOfSeason: number;
  /** Representative integer temperature in degrees C (-20..45). */
  temperature: number;
  temperatureBand: TemperatureBand;
  activeHazard: ActiveHazard | null;
  /** Day the most recent hazard started (0 = none yet). */
  lastHazardDay: number;
  /** Last day a hazard ended (0 = none yet); used for cooldown. */
  lastHazardEndDay: number;
  /** Last simulated day whose hazard daily roll/stress pass ran. */
  lastDailyDay: number;
}

/** One active/recent illness episode on a resident (bounded fields only). */
export interface ResidentIllness {
  kind: IllnessKind;
  severity: HazardSeverity;
  /** Simulated day the illness was contracted/exposed. */
  startDay: number;
  /** First simulated day symptoms/contagiousness apply (startDay or startDay+1). */
  symptomDay: number;
  /** Expected recovery day (inclusive end of symptomatic period). */
  endDay: number;
  /** True once a doctor treated this episode at the clinic. */
  treated: boolean;
  /** Day of treatment (0 when untreated). */
  treatmentDay: number;
}

/** Persisted/replicated per-resident health, immunity and illness state. */
export interface ResidentHealthComponent {
  /** General condition 1..100. */
  health: number;
  /** Resistance 0..100 (raised by recovery, slowly decays toward ~35). */
  immunity: number;
  illness: ResidentIllness | null;
  /** Last simulated day whose daily health pass ran. */
  lastCheckDay: number;
  /** Last day a clinic visit treated this resident. */
  lastClinicDay: number;
}

/** Persisted/replicated town health bookkeeping singleton. */
export interface TownHealthComponent {
  /** Last simulated day whose daily health pass completed. */
  lastDailyDay: number;
  /** Last day with one or more new illness onsets (0 = none). */
  lastOnsetDay: number;
}

export type IncidentStatus = "pending" | "resolved" | "prevented" | "unresolved";

/** One security incident (bounded state; persisted in active/last incident). */
export interface SecurityIncident {
  id: string;
  kind: IncidentKind;
  day: number;
  placeId: string;
  severity: HazardSeverity;
  status: IncidentStatus;
  /** Primary resident involved (victim/participant), or null if none. */
  victimId: string | null;
  /** Secondary resident for disputes, or null. */
  otherId: string | null;
  /** Guard who responded/resolved, or null when prevented at patrol level. */
  responderId: string | null;
  reportedTick: number;
  /** Tick at which the guard response resolves (reportedTick + responseTicks). */
  resolveTick: number;
  resolvedTick: number | null;
  /** Coins permanently lost in an unresolved theft (0 otherwise). */
  lossCoins: number;
  /** Health lost by injured residents (0 otherwise). */
  injuryHealthLoss: number;
}

/** Persisted/replicated security state singleton (patrol/trust/active incident). */
export interface TownSecurityComponent {
  /** Last simulated day whose daily incident roll ran. */
  lastDailyDay: number;
  /** Town safety/trust level 0..100. */
  securityLevel: number;
  /** Pending incident awaiting guard response (null when none). */
  activeIncident: SecurityIncident | null;
  /** Most recent resolved/prevented/unresolved incident (for UI/trace). */
  lastIncident: SecurityIncident | null;
  lastIncidentDay: number;
  /** Earliest simulated day a new incident may start. */
  cooldownUntilDay: number;
  /** Cumulative guard patrol responses/resolutions (persisted bookkeeping). */
  patrols: number;
}

export interface TownStatsComponent {
  residents: number;
  wildlife: number;
  domestic: number;
  hunts: number;
  socialEncounters: number;
  meals: number;
  births: number;
  /** Non-predation deaths (starvation + old age). */
  naturalDeaths: number;
  starvationDeaths: number;
  oldAgeDeaths: number;
  /** Highest animal generation currently/past born (founders = 0). */
  maxGeneration: number;
  /** Humans born since world creation. */
  residentBirths: number;
  /** Human deaths since world creation (all causes; currently old age). */
  residentDeaths: number;
  /** Human old-age deaths. */
  residentOldAgeDeaths: number;
  /** Human marriages performed. */
  marriages: number;
  /** Highest human generation currently/past born (founders = 0). */
  residentMaxGeneration: number;
  /** Long-term memory records added (including consolidated refreshes). */
  memoriesRecorded: number;
  /** Memories dropped by decay/forgetting/capacity eviction. */
  memoriesForgotten: number;
  /** Directed relationship edges that newly became friend/close friend. */
  friendshipsFormed: number;
  /** Conflict encounters recorded between residents. */
  conflicts: number;
  /** Total skill level-ups across residents. */
  skillLevelUps: number;
  /** New runtime relationship edges created after initial/family setup. */
  relationshipEdgesFormed: number;
  /** Relationship edges removed by decay/pruning/death cleanup. */
  relationshipEdgesPruned: number;
  /** Current town money supply (resident + visitor wallets + accounts + treasury; excludes external). */
  moneySupply: number;
  /** Cumulative gross wages paid to workers. */
  wagesPaid: number;
  /** Cumulative taxes/levies collected by the treasury. */
  taxesCollected: number;
  /** Cumulative treasury subsidies covering employer wage shortfalls. */
  subsidiesPaid: number;
  /** Cumulative treasury spending on safety-net relief meals. */
  reliefSpent: number;
  /** Cumulative retail purchase transactions (meals/items/luxuries). */
  purchases: number;
  /** Cumulative coins spent by residents on retail purchases. */
  retailSpent: number;
  /** Meals eaten from household pantries. */
  mealsHome: number;
  /** Meals purchased at tavern/bakery. */
  mealsPurchased: number;
  /** Safety-net relief meals provided when a resident/household cannot pay. */
  mealsRelief: number;
  /** Crop units harvested from town fields. */
  cropsHarvested: number;
  /** Goods units produced by workplace recipes. */
  goodsProduced: number;
  /** Goods/meal units consumed by residents. */
  goodsConsumed: number;
  /** Goods units imported from the external caravan. */
  tradeImports: number;
  /** Goods units exported to the external caravan. */
  tradeExports: number;
  /** Successful visitor interior enter commands. */
  interiorVisits: number;
  /** Home tier upgrades completed (online). */
  homeUpgrades: number;
  /** Furniture/decor items added to homes via purchases. */
  furnitureBought: number;
  /** Household home cleaning actions completed. */
  homeCleanings: number;
  /** Household-funded home repair actions completed. */
  homeRepairs: number;
  /** Successful visitor dialogue interactions. */
  visitorTalks: number;
  /** Successful visitor buy/sell trade actions. */
  visitorTrades: number;
  /** Successful visitor gift actions. */
  visitorGifts: number;
  /** Visitor quest offers accepted. */
  visitorQuestsAccepted: number;
  /** Visitor quests completed and turned in. */
  visitorQuestsCompleted: number;
  /** Cumulative coins spent by visitors on purchases. */
  visitorCoinsSpent: number;
  /** Cumulative coins earned by visitors (sales + quest rewards). */
  visitorCoinsEarned: number;
  /** Hazard windows started (roadmap 2.4). */
  hazards: number;
  /** Simulated hazard-active days elapsed (one increment per active hazard day). */
  hazardDays: number;
  /** New resident illness onsets. */
  illnesses: number;
  /** Residents who recovered from an illness episode. */
  recoveries: number;
  /** Resident deaths caused by illness. */
  illnessDeaths: number;
  /** Clinic treatments performed by doctors. */
  clinicVisits: number;
  /** Security incidents generated (including prevented). */
  incidents: number;
  /** Incidents resolved or prevented by guards. */
  incidentsResolved: number;
  /** Incidents prevented by guard patrols/coverage before escalation. */
  incidentsPrevented: number;
  /** Cumulative guard patrol/resolution responses. */
  patrols: number;
}

export type TownAICircuitState = "closed" | "open" | "half_open";

export interface TownAIStatsComponent {
  /** Service active and configured with a base URL (paused services stay enabled). */
  enabled: boolean;
  paused: boolean;
  /** Secret-free active model name ("" when no AI service is attached). */
  model: string;
  assigned: number;
  requests: number;
  /** Alias of `requests` (total launched model calls). */
  totalRequests: number;
  ok: number;
  invalid: number;
  errors: number;
  fallbacks: number;
  skipped: number;
  rateLimited: number;
  planSteps: number;
  planCompletions: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
  circuitState: TownAICircuitState;
  consecutiveFailures: number;
}

/** One queued multi-step AI plan step (resolved, bounded untilTicks). */
export interface ResidentAIPlanStepState {
  action: AiAction;
  target: string | null;
  reason: string;
  untilTicks: number;
}

/**
 * Transient multi-step AI plan progress for a resident (not persisted, so a
 * restored world drops the plan and falls back to the restored directive/BT;
 * replicated so dashboards can show the active goal/step).
 */
export interface ResidentAIPlanComponent {
  goal: string;
  steps: ResidentAIPlanStepState[];
  index: number;
  issuedTick: number;
  stepStartedTick: number;
  stepUntilTick: number;
  updatedTick: number;
}

export interface TownRuntimeComponent {
  /** Remaining town-event emissions allowed for the current tick. */
  eventBudget: number;
  /** Last tick each event kind was emitted (per-kind cooldowns). */
  lastEventTick: Record<string, number>;
  /** Transient deferred housing summary event when the day-boundary budget was exhausted. */
  pendingHousingEvent?: {
    text: string;
    extra: Record<string, unknown>;
    queuedTick: number;
  };
}

export const ResidentInfo = defineComponent<ResidentInfoComponent>("ResidentInfo", {
  replicated: true,
  persist: true,
});

export const ResidentState = defineComponent<ResidentStateComponent>("ResidentState", {
  replicated: true,
  persist: true,
});

export const ResidentNeeds = defineComponent<ResidentNeedsComponent>("ResidentNeeds", {
  replicated: true,
  persist: true,
});

export const ResidentDirective = defineComponent<ResidentDirectiveComponent>(
  "ResidentDirective",
  { replicated: true, persist: true },
);

export const ResidentAIPlan = defineComponent<ResidentAIPlanComponent>(
  "ResidentAIPlan",
  { replicated: true, persist: false },
);

export const ResidentPreferences = defineComponent<ResidentPreferencesComponent>(
  "ResidentPreferences",
  { replicated: true, persist: true },
);

export const ResidentMotion = defineComponent<ResidentMotionComponent>("ResidentMotion", {
  replicated: false,
  persist: false,
});

export const Emotions = defineComponent<EmotionsComponent>("Emotions", {
  replicated: true,
  persist: true,
});

export const VisitorInfo = defineComponent<VisitorInfoComponent>("VisitorInfo", {
  replicated: true,
  persist: true,
});

export const VisitorIndoor = defineComponent<VisitorIndoorComponent>("VisitorIndoor", {
  replicated: true,
  persist: true,
});

export const VisitorIntent = defineComponent<VisitorIntentComponent>("VisitorIntent", {
  replicated: false,
  persist: false,
});

export const VisitorProfile = defineComponent<VisitorProfileComponent>("VisitorProfile", {
  replicated: true,
  persist: true,
});

export const VisitorQuests = defineComponent<VisitorQuestsComponent>("VisitorQuests", {
  replicated: true,
  persist: true,
});

export const ResidentVisitorBonds = defineComponent<ResidentVisitorBondsComponent>(
  "ResidentVisitorBonds",
  { replicated: true, persist: true },
);

export const VisitorInteractionRuntime = defineComponent<VisitorInteractionRuntimeComponent>(
  "VisitorInteractionRuntime",
  { replicated: false, persist: false },
);

export const TownWork = defineComponent<TownWorkComponent>("TownWork", {
  replicated: true,
  persist: true,
});

export const TownInteriors = defineComponent<TownInteriorsComponent>("TownInteriors", {
  replicated: true,
  persist: true,
});

export const TownConstruction = defineComponent<TownConstructionComponent>("TownConstruction", {
  replicated: true,
  persist: true,
});

export const AnimalInfo = defineComponent<AnimalInfoComponent>("AnimalInfo", {
  replicated: true,
  persist: true,
});

export const AnimalState = defineComponent<AnimalStateComponent>("AnimalState", {
  replicated: true,
  persist: true,
});

export const AnimalPreferences = defineComponent<AnimalPreferencesComponent>(
  "AnimalPreferences",
  { replicated: true, persist: true },
);

export const AnimalGenome = defineComponent<AnimalGenomeComponent>("AnimalGenome", {
  replicated: true,
  persist: true,
});

export const AnimalLifecycle = defineComponent<AnimalLifecycleComponent>("AnimalLifecycle", {
  replicated: true,
  persist: true,
  // Age/satiety change every tick; refresh clients every 10 ticks (2 Hz) to
  // keep delta sync light. World state/snapshots remain tick-exact.
  replicateEveryTicks: 10,
});

export const ResidentGenome = defineComponent<ResidentGenomeComponent>("ResidentGenome", {
  replicated: true,
  persist: true,
});

export const TownWorldMeta = defineComponent<TownWorldMetaComponent>("TownWorldMeta", {
  replicated: false,
  persist: true,
});

export const TownForage = defineComponent<TownForageComponent>("TownForage", {
  replicated: true,
  persist: true,
});

export const TownEcology = defineComponent<TownEcologyComponent>("TownEcology", {
  replicated: false,
  persist: true,
});

export const TownExposure = defineComponent<TownExposureComponent>("TownExposure", {
  replicated: true,
  persist: true,
});

export const AnimalMotion = defineComponent<AnimalMotionComponent>("AnimalMotion", {
  replicated: false,
  persist: false,
});

export const TownClock = defineComponent<TownClockComponent>("TownClock", {
  replicated: true,
  persist: true,
});

export const TownWeather = defineComponent<TownWeatherComponent>("TownWeather", {
  replicated: true,
  persist: true,
});

export const TownHazards = defineComponent<TownHazardsComponent>("TownHazards", {
  replicated: true,
  persist: true,
});

export const ResidentHealth = defineComponent<ResidentHealthComponent>("ResidentHealth", {
  replicated: true,
  persist: true,
});

export const TownHealth = defineComponent<TownHealthComponent>("TownHealth", {
  replicated: true,
  persist: true,
});

export const TownSecurity = defineComponent<TownSecurityComponent>("TownSecurity", {
  replicated: true,
  persist: true,
});

export const TownStats = defineComponent<TownStatsComponent>("TownStats", {
  replicated: true,
  persist: true,
});

export const ResidentLifecycle = defineComponent<ResidentLifecycleComponent>(
  "ResidentLifecycle",
  { replicated: true, persist: true },
);

export const ResidentFamily = defineComponent<ResidentFamilyComponent>("ResidentFamily", {
  replicated: true,
  persist: true,
});

export const ResidentMemory = defineComponent<ResidentMemoryComponent>("ResidentMemory", {
  replicated: true,
  persist: true,
});

export const ResidentRelationships = defineComponent<ResidentRelationshipsComponent>(
  "ResidentRelationships",
  { replicated: true, persist: true },
);

export const ResidentSkills = defineComponent<ResidentSkillsComponent>("ResidentSkills", {
  replicated: true,
  persist: true,
});

export const ResidentEconomy = defineComponent<ResidentEconomyComponent>("ResidentEconomy", {
  replicated: true,
  persist: true,
});

export const TownEconomy = defineComponent<TownEconomyComponent>("TownEconomy", {
  replicated: true,
  persist: true,
});

export const TownCrops = defineComponent<TownCropsComponent>("TownCrops", {
  replicated: true,
  persist: true,
});

export const TownDemography = defineComponent<TownDemographyComponent>("TownDemography", {
  replicated: true,
  persist: true,
});

export const TownAIStats = defineComponent<TownAIStatsComponent>("TownAIStats", {
  replicated: true,
  persist: false,
});

export const TownRuntime = defineComponent<TownRuntimeComponent>("TownRuntime", {
  replicated: false,
  persist: false,
});

/** All components registered on the world by the town game definition. */
export const ALL_TOWN_COMPONENTS = [
  ResidentInfo,
  ResidentState,
  ResidentNeeds,
  ResidentHealth,
  ResidentPreferences,
  ResidentDirective,
  ResidentAIPlan,
  ResidentMotion,
  VisitorInfo,
  VisitorIndoor,
  VisitorIntent,
  VisitorProfile,
  VisitorQuests,
  ResidentVisitorBonds,
  VisitorInteractionRuntime,
  TownWork,
  TownInteriors,
  TownConstruction,
  AnimalInfo,
  AnimalState,
  AnimalPreferences,
  AnimalGenome,
  AnimalLifecycle,
  AnimalMotion,
  ResidentGenome,
  ResidentLifecycle,
  ResidentFamily,
  ResidentMemory,
  ResidentRelationships,
  ResidentSkills,
  ResidentEconomy,
  TownEconomy,
  TownCrops,
  TownDemography,
  TownWorldMeta,
  TownForage,
  TownEcology,
  TownExposure,
  Emotions,
  TownClock,
  TownWeather,
  TownHazards,
  TownHealth,
  TownSecurity,
  TownStats,
  TownAIStats,
  TownRuntime,
] as const;
