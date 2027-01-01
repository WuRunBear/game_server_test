/**
 * Code-first GOAP (Goal-Oriented Action Planning) for the island-life NPCs.
 *
 * The planner is a bounded Dijkstra search over a compact symbolic state made
 * of booleans and small capped integers. Actions are plain data definitions
 * with preconditions, effects and costs; the runtime maps each selected action
 * id to concrete world execution (walking, gathering, crafting, cooking, ...).
 * Nothing here mutates the world or uses Math.random / wall-clock time.
 */

export type LifeStateValue = number | boolean;
export type LifeState = Record<string, LifeStateValue>;

export type LifeStateCondition =
  | boolean
  | number
  | {
      readonly min?: number;
      readonly max?: number;
      readonly equals?: number | boolean;
    };

export type LifeStateEffect =
  | LifeStateValue
  | {
      readonly add: number;
      readonly min?: number;
      readonly max?: number;
    };

export interface LifeGoapAction {
  readonly id: string;
  readonly label: string;
  readonly cost: number;
  readonly preconditions: Readonly<Record<string, LifeStateCondition>>;
  readonly effects: Readonly<Record<string, LifeStateEffect>>;
}

export interface LifePlanOptions {
  /** Hard expansion bound; the search fails gracefully when exceeded. */
  readonly maxExpanded?: number;
  /** Hard accumulated-cost bound; paths above it are pruned. */
  readonly maxCost?: number;
  /** Per-action effective cost overrides (failures penalise actions). */
  readonly costOverrides?: Readonly<Record<string, number>>;
}

export interface LifePlanResult {
  readonly goalId: string;
  readonly actions: LifeGoapAction[];
  /** Convenience list of action ids in execution order. */
  readonly ids: string[];
  readonly cost: number;
  readonly expanded: number;
}

export type LifeGoalId =
  | "drink"
  | "eat"
  | "warm"
  | "rest"
  | "socialize"
  | "shelter"
  | "heal"
  | "leisure"
  | "build_storehouse"
  | "build_workshop"
  | "farm"
  | "stockpile"
  | "task_food"
  | "task_harvest"
  | "task_tool";

const LIFE_GOAP_ACTION_LIST: LifeGoapAction[] = [
  {
    id: "drink",
    label: "drink",
    cost: 1,
    preconditions: { hydrated: false },
    effects: { hydrated: true },
  },
  {
    id: "gather_berries",
    label: "gather berries",
    cost: 2,
    preconditions: { berriesAvailable: true, hasBerry: false, hasFood: false },
    effects: { hasBerry: true, hasFood: true },
  },
  {
    id: "gather_wood",
    label: "gather wood",
    cost: 2,
    preconditions: { woodAvailable: true, wood: { max: 8 } },
    // Handler yields 1 wood per gather (trees/driftwood); keep planner and
    // runtime effects aligned so material plans succeed on the first attempt.
    effects: { wood: { add: 1, min: 0, max: 9 } },
  },
  {
    id: "gather_stone",
    label: "gather stone",
    cost: 2,
    preconditions: { stoneAvailable: true, stone: { max: 4 } },
    effects: { stone: { add: 1, min: 0, max: 5 } },
  },
  {
    id: "withdraw_wood",
    label: "withdraw wood from storehouse",
    // Shared stockpile is cheaper than gathering when available.
    cost: 1,
    preconditions: { storageWoodAvailable: true, wood: { max: 8 } },
    effects: { wood: { add: 1, min: 0, max: 9 } },
  },
  {
    id: "withdraw_stone",
    label: "withdraw stone from storehouse",
    cost: 1,
    preconditions: { storageStoneAvailable: true, stone: { max: 4 } },
    effects: { stone: { add: 1, min: 0, max: 5 } },
  },
  {
    id: "gather_herb",
    label: "gather herb",
    cost: 2,
    preconditions: { herbAvailable: true, hasHerb: false },
    effects: { hasHerb: true },
  },
  {
    id: "craft_spear",
    label: "craft spear",
    cost: 1,
    preconditions: { wood: { min: 2 }, stone: { min: 1 }, hasSpear: false },
    effects: {
      wood: { add: -2, min: 0, max: 9 },
      stone: { add: -1, min: 0, max: 5 },
      hasSpear: true,
    },
  },
  {
    id: "craft_fishing_rod",
    label: "craft fishing rod",
    cost: 1,
    preconditions: { wood: { min: 3 }, stone: { min: 1 }, hasRod: false },
    effects: {
      wood: { add: -3, min: 0, max: 9 },
      stone: { add: -1, min: 0, max: 5 },
      hasRod: true,
    },
  },
  {
    id: "fish",
    label: "fish",
    cost: 3,
    preconditions: {
      hasRod: true,
      fishAvailable: true,
      hasRaw: false,
      hasFood: false,
    },
    effects: { hasRaw: true, hasFood: true },
  },
  {
    id: "hunt",
    label: "hunt",
    cost: 3,
    preconditions: {
      hasSpear: true,
      gameAvailable: true,
      hasRaw: false,
      hasFood: false,
    },
    effects: { hasRaw: true, hasFood: true },
  },
  {
    id: "cook",
    label: "cook",
    cost: 1,
    preconditions: { hasRaw: true, fireLit: true, hasCooked: false },
    effects: { hasRaw: false, hasCooked: true, hasFood: true },
  },
  {
    id: "eat",
    label: "eat cooked food",
    cost: 1,
    preconditions: { hasCooked: true, fed: false },
    effects: {
      hasCooked: false,
      hasRaw: false,
      hasBerry: false,
      hasFood: false,
      fed: true,
    },
  },
  {
    id: "eat_berries",
    label: "eat berries",
    cost: 2,
    preconditions: { hasBerry: true, fed: false },
    effects: { hasBerry: false, hasFood: false, fed: true },
  },
  {
    id: "eat_raw",
    label: "eat raw food",
    // Raw food carries a health penalty; cooking at a fire is strongly
    // preferred whenever building/reaching a fire is feasible (the full
    // gather -> build -> cook -> eat chain costs ~14 from empty inventory).
    cost: 20,
    preconditions: { hasRaw: true, fed: false },
    effects: { hasRaw: false, hasFood: false, fed: true },
  },
  {
    id: "eat_from_storage",
    label: "eat from settlement storehouse",
    cost: 3,
    preconditions: { storageFoodAvailable: true, fed: false },
    effects: { fed: true },
  },
  {
    id: "harvest_crop",
    label: "harvest settlement crop",
    cost: 1,
    preconditions: {
      canFarm: true,
      cropReady: true,
      hasBerry: false,
      hasFood: false,
    },
    effects: { hasBerry: true, hasFood: true },
  },
  {
    id: "refuel_fire",
    label: "refuel campfire",
    cost: 1,
    preconditions: { wood: { min: 1 }, fireNearby: true, fireLit: false },
    effects: {
      wood: { add: -1, min: 0, max: 9 },
      fireLit: true,
    },
  },
  {
    id: "build_campfire",
    label: "build campfire",
    cost: 2,
    preconditions: { wood: { min: 3 }, stone: { min: 2 }, fireLit: false },
    effects: {
      wood: { add: -3, min: 0, max: 9 },
      stone: { add: -2, min: 0, max: 5 },
      fireLit: true,
    },
  },
  {
    id: "build_shelter",
    label: "build shelter",
    cost: 2,
    preconditions: { wood: { min: 5 }, stone: { min: 1 }, shelterBuilt: false },
    effects: {
      wood: { add: -5, min: 0, max: 9 },
      stone: { add: -1, min: 0, max: 5 },
      shelterBuilt: true,
    },
  },
  {
    id: "build_storehouse",
    label: "build storehouse",
    cost: 2,
    preconditions: { wood: { min: 6 }, stone: { min: 2 }, storehouseBuilt: false },
    effects: {
      wood: { add: -6, min: 0, max: 9 },
      stone: { add: -2, min: 0, max: 5 },
      storehouseBuilt: true,
    },
  },
  {
    id: "build_workshop",
    label: "build workshop",
    cost: 2,
    preconditions: { wood: { min: 6 }, stone: { min: 3 }, workshopBuilt: false },
    effects: {
      wood: { add: -6, min: 0, max: 9 },
      stone: { add: -3, min: 0, max: 5 },
      workshopBuilt: true,
    },
  },
  {
    id: "deposit_surplus",
    label: "stockpile surplus in storehouse",
    cost: 2,
    // Stage/facility-gated: `canStockpile` only when camp+ owns a storehouse
    // with free capacity and the NPC carries surplus above personal reserves.
    preconditions: { canStockpile: true, stockpiled: false },
    effects: { stockpiled: true },
  },
  {
    id: "plant_crop",
    label: "plant settlement crop",
    cost: 3,
    preconditions: {
      canFarm: true,
      cropNeeded: true,
      plantReady: true,
      cropPlanted: false,
    },
    effects: { cropPlanted: true, plantReady: false },
  },
  {
    id: "gather_task_berries",
    label: "gather extra berries for settlement task",
    cost: 2,
    preconditions: {
      canTaskStockpile: true,
      berriesAvailable: true,
      taskFoodReady: false,
    },
    effects: { taskFoodReady: true, hasBerry: true, hasFood: true },
  },
  {
    id: "deposit_task_food",
    label: "deposit task food in storehouse",
    cost: 2,
    preconditions: { canTaskStockpile: true, taskFoodReady: true },
    effects: { taskFoodReady: false, taskFoodDeposited: true },
  },
  {
    id: "harvest_task_crop",
    label: "harvest crop for settlement task",
    cost: 1,
    preconditions: { canTaskHarvest: true, cropReady: true },
    effects: { taskHarvested: true, hasBerry: true, hasFood: true },
  },
  {
    id: "warm_up",
    label: "warm up by fire",
    cost: 2,
    preconditions: { fireLit: true, warm: false },
    effects: { warm: true },
  },
  {
    id: "warm_up_shelter",
    label: "shelter from cold",
    cost: 2,
    preconditions: { shelterBuilt: true, warm: false },
    effects: { warm: true },
  },
  {
    id: "rest",
    label: "rest",
    cost: 2,
    preconditions: { rested: false },
    effects: { rested: true },
  },
  {
    id: "socialize",
    label: "socialize",
    cost: 2,
    preconditions: { socialized: false },
    effects: { socialized: true },
  },
  {
    id: "heal",
    label: "use herb",
    cost: 2,
    preconditions: { hasHerb: true, healed: false },
    effects: { hasHerb: false, healed: true },
  },
  {
    id: "leisure",
    label: "relax at camp",
    cost: 2,
    // Stage-gated: `canLeisure` is only set for village/town members.
    preconditions: { canLeisure: true, relaxed: false },
    effects: { relaxed: true },
  },
];
export const LIFE_GOAP_ACTIONS: readonly LifeGoapAction[] = Object.freeze(LIFE_GOAP_ACTION_LIST);

export const LIFE_GOAP_ACTION_BY_ID: Readonly<Record<string, LifeGoapAction>> = Object.freeze(
  Object.fromEntries(LIFE_GOAP_ACTIONS.map((action) => [action.id, action])),
);

export const LIFE_GOAP_GOALS: Readonly<
  Record<LifeGoalId, Readonly<Record<string, LifeStateCondition>>>
> = Object.freeze({
  drink: Object.freeze({ hydrated: true }),
  eat: Object.freeze({ fed: true }),
  warm: Object.freeze({ warm: true }),
  rest: Object.freeze({ rested: true }),
  socialize: Object.freeze({ socialized: true }),
  shelter: Object.freeze({ shelterBuilt: true }),
  heal: Object.freeze({ healed: true }),
  leisure: Object.freeze({ relaxed: true }),
  build_storehouse: Object.freeze({ storehouseBuilt: true }),
  build_workshop: Object.freeze({ workshopBuilt: true }),
  farm: Object.freeze({ cropPlanted: true }),
  stockpile: Object.freeze({ stockpiled: true }),
  task_food: Object.freeze({ taskFoodDeposited: true }),
  task_harvest: Object.freeze({ taskHarvested: true }),
  task_tool: Object.freeze({ hasSpear: true }),
});

/** Default symbolic starting state for the island-life action catalogue. */
export function initialLifePlannerState(overrides: LifeState = {}): LifeState {
  return {
    wood: 0,
    stone: 0,
    woodAvailable: true,
    stoneAvailable: true,
    berriesAvailable: true,
    herbAvailable: true,
    gameAvailable: true,
    fishAvailable: true,
    hasBerry: false,
    hasRaw: false,
    hasCooked: false,
    hasFood: false,
    hasHerb: false,
    hasRod: false,
    hasSpear: false,
    fireNearby: false,
    fireLit: false,
    shelterBuilt: false,
    hydrated: false,
    fed: false,
    warm: false,
    rested: false,
    socialized: false,
    healed: false,
    canLeisure: false,
    relaxed: false,
    storageFoodAvailable: false,
    storageWoodAvailable: false,
    storageStoneAvailable: false,
    storehouseBuilt: false,
    workshopBuilt: false,
    canStockpile: false,
    stockpiled: false,
    canFarm: false,
    cropNeeded: false,
    plantReady: false,
    cropReady: false,
    cropPlanted: false,
    canTaskStockpile: false,
    canTaskHarvest: false,
    taskFoodReady: false,
    taskFoodDeposited: false,
    taskHarvested: false,
    ...overrides,
  };
}

function valueMatchesCondition(value: LifeStateValue | undefined, condition: LifeStateCondition): boolean {
  if (typeof condition === "boolean") return value === condition;
  if (typeof condition === "number") return value === condition;
  const actual = typeof value === "number" ? value : value === true ? 1 : 0;
  if (condition.equals !== undefined) {
    return typeof condition.equals === "boolean"
      ? (value === true) === condition.equals
      : actual === condition.equals;
  }
  if (condition.min !== undefined && actual < condition.min) return false;
  if (condition.max !== undefined && actual > condition.max) return false;
  return true;
}

export function lifeStateSatisfiesConditions(
  state: LifeState,
  conditions: Readonly<Record<string, LifeStateCondition>>,
): boolean {
  for (const key of Object.keys(conditions).sort()) {
    const condition = conditions[key]!;
    if (!valueMatchesCondition(state[key], condition)) return false;
  }
  return true;
}

export function applyLifeGoapAction(state: LifeState, action: LifeGoapAction): LifeState {
  const next: LifeState = { ...state };
  for (const key of Object.keys(action.effects).sort()) {
    const effect = action.effects[key]!;
    if (typeof effect === "boolean" || typeof effect === "number") {
      next[key] = effect;
      continue;
    }
    const current = typeof next[key] === "number" ? (next[key] as number) : 0;
    let value = current + effect.add;
    if (effect.min !== undefined) value = Math.max(effect.min, value);
    if (effect.max !== undefined) value = Math.min(effect.max, value);
    next[key] = value;
  }
  return next;
}

interface OpenNode {
  readonly key: string;
  readonly state: LifeState;
  readonly g: number;
}

class MinHeap {
  private readonly items: OpenNode[] = [];

  get size(): number {
    return this.items.length;
  }

  private less(a: OpenNode, b: OpenNode): boolean {
    if (a.g !== b.g) return a.g < b.g;
    return a.key < b.key;
  }

  push(node: OpenNode): void {
    const items = this.items;
    items.push(node);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!this.less(items[index]!, items[parent]!)) break;
      const tmp = items[parent]!;
      items[parent] = items[index]!;
      items[index] = tmp;
      index = parent;
    }
  }

  pop(): OpenNode | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && this.less(items[left]!, items[smallest]!)) smallest = left;
        if (right < items.length && this.less(items[right]!, items[smallest]!)) smallest = right;
        if (smallest === index) break;
        const tmp = items[smallest]!;
        items[smallest] = items[index]!;
        items[index] = tmp;
        index = smallest;
      }
    }
    return top;
  }
}

function defaultBooleanKeys(initial: LifeState): Set<string> {
  const booleans = new Set<string>();
  for (const key of Object.keys(initial)) {
    if (typeof initial[key] === "boolean") booleans.add(key);
  }
  for (const action of LIFE_GOAP_ACTIONS) {
    for (const key of Object.keys(action.effects)) {
      const effect = action.effects[key]!;
      if (typeof effect === "boolean") booleans.add(key);
    }
  }
  return booleans;
}

interface CompiledCondition {
  idx: number;
  kind: 0 | 1 | 2; // 0 bool eq, 1 numeric eq, 2 numeric range
  bool: boolean;
  num: number;
  min: number;
  max: number;
}

interface CompiledEffect {
  idx: number;
  kind: 0 | 1 | 2; // 0 set bool/number, 1 add numeric
  value: boolean | number;
  add: number;
  min: number;
  max: number;
}

interface CompiledAction {
  action: LifeGoapAction;
  cost: number;
  preconditions: CompiledCondition[];
  effects: CompiledEffect[];
}

function compileCondition(
  key: string,
  condition: LifeStateCondition,
  keyIndex: ReadonlyMap<string, number>,
): CompiledCondition {
  const idx = keyIndex.get(key) ?? 0;
  if (typeof condition === "boolean") {
    return { idx, kind: 0, bool: condition, num: 0, min: 0, max: 0 };
  }
  if (typeof condition === "number") {
    return { idx, kind: 1, bool: false, num: condition, min: 0, max: 0 };
  }
  if (condition.equals !== undefined && typeof condition.equals !== "boolean") {
    return { idx, kind: 1, bool: false, num: condition.equals, min: 0, max: 0 };
  }
  if (condition.equals !== undefined && typeof condition.equals === "boolean") {
    return { idx, kind: 0, bool: condition.equals, num: 0, min: 0, max: 0 };
  }
  return {
    idx,
    kind: 2,
    bool: false,
    num: 0,
    min: condition.min ?? -Infinity,
    max: condition.max ?? Infinity,
  };
}

function compileEffect(
  key: string,
  effect: LifeStateEffect,
  keyIndex: ReadonlyMap<string, number>,
): CompiledEffect {
  const idx = keyIndex.get(key) ?? 0;
  if (typeof effect === "boolean" || typeof effect === "number") {
    return { idx, kind: 0, value: effect, add: 0, min: 0, max: 0 };
  }
  return {
    idx,
    kind: 1,
    value: 0,
    add: effect.add,
    min: effect.min ?? -Infinity,
    max: effect.max ?? Infinity,
  };
}

function conditionHolds(condition: CompiledCondition, state: Array<number | boolean>): boolean {
  const value = state[condition.idx];
  if (condition.kind === 0) {
    return (value === true) === condition.bool;
  }
  const numeric = typeof value === "number" ? value : value === true ? 1 : 0;
  if (condition.kind === 1) return numeric === condition.num;
  return numeric >= condition.min && numeric <= condition.max;
}

function goalSatisfied(
  goal: readonly CompiledCondition[],
  state: Array<number | boolean>,
): boolean {
  for (let i = 0; i < goal.length; i += 1) {
    if (!conditionHolds(goal[i]!, state)) return false;
  }
  return true;
}

function maxNumericForKey(
  key: string,
  initial: LifeState,
  actions: readonly LifeGoapAction[],
  goalConditions: Readonly<Record<string, LifeStateCondition>>,
): number {
  let max = 0;
  const initialValue = initial[key];
  if (typeof initialValue === "number" && Number.isFinite(initialValue)) {
    max = Math.max(max, Math.ceil(initialValue));
  }
  const condMax = (condition: LifeStateCondition): void => {
    if (typeof condition === "number") max = Math.max(max, Math.ceil(condition));
    else if (typeof condition === "object") {
      if (typeof condition.equals === "number") max = Math.max(max, Math.ceil(condition.equals));
      if (typeof condition.max === "number" && Number.isFinite(condition.max)) {
        max = Math.max(max, Math.ceil(condition.max));
      }
      if (typeof condition.min === "number" && Number.isFinite(condition.min)) {
        max = Math.max(max, Math.ceil(condition.min));
      }
    }
  };
  for (const action of actions) {
    const condition = action.preconditions[key];
    if (condition !== undefined) condMax(condition);
    const effect = action.effects[key];
    if (effect !== undefined) {
      if (typeof effect === "number") max = Math.max(max, Math.ceil(effect));
      else if (typeof effect === "object") {
        if (typeof effect.max === "number" && Number.isFinite(effect.max)) {
          max = Math.max(max, Math.ceil(effect.max));
        } else {
          max = Math.max(max, max + Math.max(1, Math.ceil(Math.abs(effect.add)) * 2));
        }
      }
    }
  }
  const goalCondition = goalConditions[key];
  if (goalCondition !== undefined) condMax(goalCondition);
  return Math.max(0, max);
}

/**
 * Bounded Dijkstra search for the cheapest action sequence reaching the goal
 * conditions. Only actions that can affect the goal (backward relevance
 * closure) are compiled, and symbolic states are packed into mixed-radix
 * integers for fast best-cost lookup. Action costs may be overridden (e.g. to
 * penalise or disable a recently failed action). Returns null when no plan
 * exists within the bounds.
 */
export function planLifeGoap(
  goalConditions: Readonly<Record<string, LifeStateCondition>>,
  initialState: LifeState,
  options: LifePlanOptions = {},
  goalId: string = "custom",
): LifePlanResult | null {
  const maxExpanded = Math.max(1, Math.floor(options.maxExpanded ?? 4000));
  const maxCost = Math.max(0, options.maxCost ?? 1000);
  const costOverrides = options.costOverrides ?? {};
  const booleanKeys = defaultBooleanKeys(initialState);

  // Backward relevance closure: keep only actions whose effects touch a key
  // needed by the goal (directly or through other relevant actions).
  const relevantKeys = new Set<string>(Object.keys(goalConditions));
  const relevantActionIndices = new Set<number>();
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < LIFE_GOAP_ACTIONS.length; i += 1) {
      if (relevantActionIndices.has(i)) continue;
      const action = LIFE_GOAP_ACTIONS[i]!;
      const effectKeys = Object.keys(action.effects);
      if (!effectKeys.some((key) => relevantKeys.has(key))) continue;
      relevantActionIndices.add(i);
      changed = true;
      for (const key of effectKeys) {
        relevantKeys.add(key);
        if (typeof action.effects[key] === "boolean") booleanKeys.add(key);
      }
      for (const key of Object.keys(action.preconditions)) relevantKeys.add(key);
    }
  }

  const sortedKeys = [...relevantKeys].sort();
  const keyIndex = new Map<string, number>();
  for (let i = 0; i < sortedKeys.length; i += 1) keyIndex.set(sortedKeys[i]!, i);

  const relevantActions: LifeGoapAction[] = [];
  for (let i = 0; i < LIFE_GOAP_ACTIONS.length; i += 1) {
    if (relevantActionIndices.has(i)) relevantActions.push(LIFE_GOAP_ACTIONS[i]!);
  }

  const keys: string[] = sortedKeys;
  const keyCount = keys.length;
  const isBoolean: boolean[] = new Array<boolean>(keyCount);
  const radix: number[] = new Array<number>(keyCount);
  const multiplier: number[] = new Array<number>(keyCount);
  let product = 1;
  let numericEncodingSafe = true;
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i]!;
    const bool = booleanKeys.has(key);
    isBoolean[i] = bool;
    if (bool) {
      radix[i] = 2;
    } else {
      const max = maxNumericForKey(key, initialState, relevantActions, goalConditions);
      radix[i] = Math.max(1, max + 1);
    }
    multiplier[i] = product;
    product *= radix[i]!;
    if (product > Number.MAX_SAFE_INTEGER) numericEncodingSafe = false;
  }

  const normalizeState = (): Array<number | boolean> => {
    const state = new Array<number | boolean>(keyCount);
    for (let i = 0; i < keyCount; i += 1) {
      const key = keys[i]!;
      const raw = initialState[key];
      if (isBoolean[i]) {
        state[i] = raw === true;
      } else {
        const numeric = typeof raw === "number" ? raw : raw === true ? 1 : 0;
        state[i] = numeric;
      }
    }
    return state;
  };

  const encodeState = (state: Array<number | boolean>): number => {
    let key = 0;
    for (let i = 0; i < keyCount; i += 1) {
      const value = state[i];
      const digit = isBoolean[i]
        ? value === true
          ? 1
          : 0
        : typeof value === "number"
          ? value
          : value === true
            ? 1
            : 0;
      key += Math.max(0, Math.round(digit)) * multiplier[i]!;
    }
    return key;
  };

  let stringKeySequence = 0;
  const encodeStateFallback = (state: Array<number | boolean>): number => {
    // Mixed radix product exceeded 2^53: use a monotonic synthetic key in a
    // side map (only reachable with enormous custom action sets).
    let key = stringKeySequence;
    stringKeySequence += 1;
    fallbackKeys.set(
      key,
      state
        .map((value) => (typeof value === "boolean" ? (value ? "1" : "0") : String(value)))
        .join("|"),
    );
    return key;
  };
  const fallbackKeys = new Map<number, string>();
  const fallbackKnown = new Map<string, number>();
  const stateKey = (state: Array<number | boolean>): number => {
    if (numericEncodingSafe) return encodeState(state);
    const serialized = state
      .map((value) => (typeof value === "boolean" ? (value ? "1" : "0") : String(value)))
      .join("|");
    const existing = fallbackKnown.get(serialized);
    if (existing !== undefined) return existing;
    const key = encodeStateFallback(state);
    fallbackKnown.set(serialized, key);
    fallbackKeys.set(key, serialized);
    return key;
  };

  const goal: CompiledCondition[] = Object.keys(goalConditions)
    .sort()
    .map((key) => compileCondition(key, goalConditions[key]!, keyIndex));

  const compiledActions: CompiledAction[] = relevantActions.map((action) => {
    const preconditions: CompiledCondition[] = [];
    for (const key of Object.keys(action.preconditions)) {
      preconditions.push(compileCondition(key, action.preconditions[key]!, keyIndex));
    }
    const effects: CompiledEffect[] = [];
    for (const key of Object.keys(action.effects)) {
      effects.push(compileEffect(key, action.effects[key]!, keyIndex));
    }
    const override = costOverrides[action.id];
    const cost = Math.max(0, Number.isFinite(override) ? (override as number) : action.cost);
    return { action, cost, preconditions, effects };
  }).filter((entry) => Number.isFinite(entry.cost));

  const start = normalizeState();
  if (goalSatisfied(goal, start)) {
    return { goalId, actions: [], ids: [], cost: 0, expanded: 0 };
  }

  interface SearchNode {
    readonly key: number;
    readonly state: Array<number | boolean>;
    readonly g: number;
  }
  class SearchHeap {
    private readonly items: SearchNode[] = [];
    get size(): number {
      return this.items.length;
    }
    private less(a: SearchNode, b: SearchNode): boolean {
      if (a.g !== b.g) return a.g < b.g;
      return a.key < b.key;
    }
    push(node: SearchNode): void {
      const items = this.items;
      items.push(node);
      let index = items.length - 1;
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (!this.less(items[index]!, items[parent]!)) break;
        const tmp = items[parent]!;
        items[parent] = items[index]!;
        items[index] = tmp;
        index = parent;
      }
    }
    pop(): SearchNode | undefined {
      const items = this.items;
      if (items.length === 0) return undefined;
      const top = items[0]!;
      const last = items.pop()!;
      if (items.length > 0) {
        items[0] = last;
        let index = 0;
        for (;;) {
          const left = index * 2 + 1;
          const right = left + 1;
          let smallest = index;
          if (left < items.length && this.less(items[left]!, items[smallest]!)) smallest = left;
          if (right < items.length && this.less(items[right]!, items[smallest]!)) smallest = right;
          if (smallest === index) break;
          const tmp = items[smallest]!;
          items[smallest] = items[index]!;
          items[index] = tmp;
          index = smallest;
        }
      }
      return top;
    }
  }

  const startKey = stateKey(start);
  const bestG = new Map<number, number>([[startKey, 0]]);
  const parents = new Map<number, { prevKey: number; actionIndex: number }>();
  const heap = new SearchHeap();
  heap.push({ key: startKey, state: start, g: 0 });
  let expanded = 0;

  while (heap.size > 0) {
    const node = heap.pop()!;
    if (node.g > (bestG.get(node.key) ?? Infinity)) continue;
    if (goalSatisfied(goal, node.state)) {
      const chain: LifeGoapAction[] = [];
      let cursor = node.key;
      while (cursor !== startKey) {
        const parent = parents.get(cursor);
        if (!parent) break;
        chain.push(compiledActions[parent.actionIndex]!.action);
        cursor = parent.prevKey;
      }
      chain.reverse();
      return {
        goalId,
        actions: chain,
        ids: chain.map((action) => action.id),
        cost: node.g,
        expanded,
      };
    }
    if (expanded >= maxExpanded) break;
    expanded += 1;

    for (let index = 0; index < compiledActions.length; index += 1) {
      const compiled = compiledActions[index]!;
      if (node.g + compiled.cost > maxCost) continue;
      let applicable = true;
      for (let p = 0; p < compiled.preconditions.length; p += 1) {
        if (!conditionHolds(compiled.preconditions[p]!, node.state)) {
          applicable = false;
          break;
        }
      }
      if (!applicable) continue;
      const next = node.state.slice();
      let changedState = false;
      for (let e = 0; e < compiled.effects.length; e += 1) {
        const effect = compiled.effects[e]!;
        if (effect.kind === 0) {
          if (next[effect.idx] !== effect.value) {
            next[effect.idx] = effect.value;
            changedState = true;
          }
        } else {
          const current =
            typeof next[effect.idx] === "number" ? (next[effect.idx] as number) : 0;
          let value = current + effect.add;
          if (effect.min !== -Infinity && value < effect.min) value = effect.min;
          if (effect.max !== Infinity && value > effect.max) value = effect.max;
          if (next[effect.idx] !== value) {
            next[effect.idx] = value;
            changedState = true;
          }
        }
      }
      if (!changedState) continue;
      const nextKey = stateKey(next);
      const nextG = node.g + compiled.cost;
      const known = bestG.get(nextKey);
      if (known !== undefined && nextG >= known) continue;
      bestG.set(nextKey, nextG);
      parents.set(nextKey, { prevKey: node.key, actionIndex: index });
      heap.push({ key: nextKey, state: next, g: nextG });
    }
  }
  return null;
}

/** Plan one of the named island-life goals (`eat`, `warm`, ...). */
export function planLifeActions(
  goalId: LifeGoalId,
  initialState: LifeState,
  options: LifePlanOptions = {},
): LifePlanResult | null {
  const conditions = LIFE_GOAP_GOALS[goalId];
  if (!conditions) return null;
  return planLifeGoap(conditions, initialState, options, goalId);
}
