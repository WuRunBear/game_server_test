/**
 * Code-first ECS components for the survival island game.
 *
 * Replication/persistence policies follow docs/survival-validation.md exactly.
 * All component values are plain JSON-serializable data.
 */
import { defineComponent } from "../../src/core/component.js";

export interface PlayerInfoComponent {
  name: string;
}

export interface HealthComponent {
  current: number;
  max: number;
}

export interface NeedsComponent {
  hunger: number;
  maxHunger: number;
  thirst: number;
  maxThirst: number;
}

export interface InventorySlot {
  itemId: string;
  count: number;
  /** Remaining durability for durable tools/weapons (optional). */
  durability?: number;
  /** World tick at which a perishable item spoils into another item (optional). */
  spoilAtTick?: number;
}

export interface InventoryComponent {
  slots: Array<InventorySlot | null>;
}

export interface EquipmentComponent {
  tool: string | null;
  weapon: string | null;
}

export interface ResourceNodeComponent {
  remaining: number;
  respawnAtTick: number;
}

export interface WorldClockComponent {
  day: number;
  timeOfDay: number;
  phase: "day" | "night";
}

export type WeatherKind = "clear" | "overcast" | "rain" | "storm";

export interface WeatherComponent {
  kind: WeatherKind;
}

export type SeasonName = "spring" | "summer" | "autumn" | "winter";

export interface SeasonComponent {
  name: SeasonName;
}

export type TideLevel = "low" | "high";

export interface TideComponent {
  level: TideLevel;
  value: number;
}

export interface CropComponent {
  growth: number;
  ready: boolean;
}

export interface StatusComponent {
  cold: boolean;
  nearFire: boolean;
}

export interface CampfireComponent {
  fuelTicks: number;
  maxFuelTicks: number;
  lit: boolean;
}

export interface CorpseComponent {
  name: string;
  items: Array<InventorySlot | null>;
  expiresAtTick: number;
}

export interface ChestComponent {
  slots: Array<InventorySlot | null>;
}

export interface SpawnPointComponent {
  x: number;
  y: number;
  space: string;
}

export interface PortalComponent {
  targetSpace: string;
  targetX: number;
  targetY: number;
}

export interface TraderComponent {
  name: string;
}

export type QuestStatus = "active" | "completed";

export interface QuestProgressState {
  status: QuestStatus;
  /** Objective id -> accumulated progress (clamped to the objective target). */
  progress: Record<string, number>;
  acceptedAtTick: number;
  updatedAtTick: number;
  completedAtTick: number | null;
}

/** Per-player quest state keyed by quest id. */
export interface QuestLogComponent {
  quests: Record<string, QuestProgressState>;
}

/** Per-player unlocked achievements keyed by achievement id -> unlock tick. */
export interface AchievementsComponent {
  unlocked: Record<string, number>;
}

/** Per-player faction standing and pledge state. */
export interface FactionsComponent {
  /** Faction id -> reputation score (clamped to the configured bounds). */
  reputation: Record<string, number>;
  pledgedFaction: string | null;
  /** Last in-game day (1-based) a faction supply bundle was claimed; 0 = never. */
  lastSupplyDay: number;
}

export interface HuntCycleComponent {
  lastNightDay: number;
  lastDay: number;
  lastBoarDay: number;
}

/** Per-space vegetation pool and cumulative ecology counters. */
export interface SpaceEcologyState {
  vegetation: number;
  starvationDeaths: number;
  birthsSuppressed: number;
}

/** Last daily weather kind used by ecology and its effective growth modifier. */
export interface EcologyWeatherState {
  kind: WeatherKind;
  /** Additive vegetation growth-ratio delta applied on the last daily step. */
  modifier: number;
}

export interface EcologyMigrationSpaceState {
  in: number;
  out: number;
  lastSeason: SeasonName | null;
}

export interface EcologyMigrationRecord {
  day: number;
  season: SeasonName;
  kind: "rabbit" | "boar";
  count: number;
  fromSpace: string;
  toSpace: string;
  reason: "scarcity";
}

/** Persisted deterministic migration scheduler and cumulative counters. */
export interface EcologyMigrationState {
  lastDay: number;
  lastSeason: SeasonName | null;
  totalIn: number;
  totalOut: number;
  events: number;
  bySpace: Record<string, EcologyMigrationSpaceState>;
  last: EcologyMigrationRecord | null;
}

/** Persisted population-level outbreak state for one space. */
export interface DiseaseOutbreakState {
  active: boolean;
  kind: "rabbit" | "boar" | null;
  infected: number;
  peakInfected: number;
  population: number;
  startedDay: number;
  endedDay: number;
  outbreaks: number;
  deaths: number;
  recovered: number;
  birthsSuppressed: number;
  immunityDays: number;
  lastDay: number;
}

/** Closed-loop vegetation/herbivore state for every survival space. */
export interface EcologyComponent {
  spaces: Record<string, SpaceEcologyState>;
  /** Optional in legacy snapshots; normalized to defaults by ensureEcology. */
  weather?: Record<string, EcologyWeatherState>;
  migration?: EcologyMigrationState;
  disease?: Record<string, DiseaseOutbreakState>;
}

/** Ecology component with all depth fields present after normalization. */
export interface NormalizedEcologyComponent extends EcologyComponent {
  weather: Record<string, EcologyWeatherState>;
  migration: EcologyMigrationState;
  disease: Record<string, DiseaseOutbreakState>;
}

export interface IntentComponent {
  dx: number;
  dy: number;
}

export interface DeadComponent {
  respawnAtTick: number;
}

export interface ActionCooldownsComponent {
  attackReadyTick: number;
  drinkReadyTick: number;
  gatherReadyTick: number;
  portalReadyTick: number;
  fishReadyTick: number;
}

export interface EnemyBrainComponent {
  targetEid: number | null;
  attackReadyTick: number;
  wanderX: number;
  wanderY: number;
  nextWanderTick: number;
  homeX: number;
  homeY: number;
}

export const PlayerInfo = defineComponent<PlayerInfoComponent>("PlayerInfo", {
  replicated: true,
  persist: true,
});

export const Health = defineComponent<HealthComponent>("Health", {
  replicated: true,
  persist: true,
});

export const Needs = defineComponent<NeedsComponent>("Needs", {
  replicated: true,
  persist: true,
});

export const Inventory = defineComponent<InventoryComponent>("Inventory", {
  replicated: "owner",
  persist: true,
});

export const Equipment = defineComponent<EquipmentComponent>("Equipment", {
  replicated: true,
  persist: true,
});

export const ResourceNode = defineComponent<ResourceNodeComponent>("ResourceNode", {
  replicated: true,
  persist: true,
});

export const WorldClock = defineComponent<WorldClockComponent>("WorldClock", {
  replicated: true,
  persist: true,
});

export const Weather = defineComponent<WeatherComponent>("Weather", {
  replicated: true,
  persist: true,
});

export const Season = defineComponent<SeasonComponent>("Season", {
  replicated: true,
  persist: true,
});

export const Tide = defineComponent<TideComponent>("Tide", {
  replicated: true,
  persist: true,
});

export const Crop = defineComponent<CropComponent>("Crop", {
  replicated: true,
  persist: true,
});

export const Status = defineComponent<StatusComponent>("Status", {
  replicated: true,
  persist: false,
});

export const Campfire = defineComponent<CampfireComponent>("Campfire", {
  replicated: true,
  persist: true,
});

export const Corpse = defineComponent<CorpseComponent>("Corpse", {
  replicated: true,
  persist: true,
});

export const HuntCycle = defineComponent<HuntCycleComponent>("HuntCycle", {
  replicated: false,
  persist: true,
});

export const Ecology = defineComponent<EcologyComponent>("Ecology", {
  replicated: true,
  persist: true,
});

export const Intent = defineComponent<IntentComponent>("Intent", {
  replicated: false,
  persist: false,
});

export const Dead = defineComponent<DeadComponent>("Dead", {
  replicated: false,
  persist: true,
});

export const ActionCooldowns = defineComponent<ActionCooldownsComponent>("ActionCooldowns", {
  replicated: false,
  persist: false,
});

export const EnemyBrain = defineComponent<EnemyBrainComponent>("EnemyBrain", {
  replicated: false,
  persist: false,
});

export const Chest = defineComponent<ChestComponent>("Chest", {
  replicated: true,
  persist: true,
});

export const SpawnPoint = defineComponent<SpawnPointComponent>("SpawnPoint", {
  replicated: true,
  persist: true,
});

export const Portal = defineComponent<PortalComponent>("Portal", {
  replicated: true,
  persist: true,
});

export const Trader = defineComponent<TraderComponent>("Trader", {
  replicated: true,
  persist: true,
});

export const QuestLog = defineComponent<QuestLogComponent>("QuestLog", {
  replicated: true,
  persist: true,
});

export const Achievements = defineComponent<AchievementsComponent>("Achievements", {
  replicated: true,
  persist: true,
});

export const Factions = defineComponent<FactionsComponent>("Factions", {
  replicated: true,
  persist: true,
});

/** All components registered on the world by the game definition. */
export const ALL_COMPONENTS = [
  PlayerInfo,
  Health,
  Needs,
  Inventory,
  Equipment,
  ResourceNode,
  WorldClock,
  Weather,
  Season,
  Tide,
  Crop,
  Status,
  Campfire,
  Corpse,
  HuntCycle,
  Ecology,
  Intent,
  Dead,
  ActionCooldowns,
  EnemyBrain,
  Chest,
  SpawnPoint,
  Portal,
  Trader,
  QuestLog,
  Achievements,
  Factions,
] as const;
