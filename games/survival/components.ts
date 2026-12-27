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

export interface HuntCycleComponent {
  lastNightDay: number;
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

export const HuntCycle = defineComponent<HuntCycleComponent>("HuntCycle", {
  replicated: false,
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

/** All components registered on the world by the game definition. */
export const ALL_COMPONENTS = [
  PlayerInfo,
  Health,
  Needs,
  Inventory,
  Equipment,
  ResourceNode,
  WorldClock,
  HuntCycle,
  Intent,
  Dead,
  ActionCooldowns,
  EnemyBrain,
] as const;
