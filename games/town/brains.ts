/**
 * Resident behavior tree (default brain) and AI-directive interpreter.
 *
 * Every resident runs the same reactive behavior tree with a deterministic
 * routine derived from role, weekend/day, and personal offsets. Top-level
 * priority order: urgent hunger/thirst -> sleep -> urgent hygiene/social ->
 * bad-weather shelter (indoor social venues) -> morning wash -> breakfast ->
 * work/school (with lunch) -> lunch -> dinner -> errands -> socializing ->
 * rest -> leisure -> wander.
 */
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import type { GameContext } from "../../src/game/definition.js";
import {
  ResidentInfo,
  ResidentNeeds,
  ResidentState,
  TownStats,
  type ActiveHazard,
  type EmotionsComponent,
  type ResidentDirectiveComponent,
  type ResidentHealthComponent,
  type ResidentInfoComponent,
  type ResidentMemoryComponent,
  type ResidentMotionComponent,
  type ResidentNeedsComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
  type ResidentSkillsComponent,
  type ResidentStateComponent,
  type TownRuntimeComponent,
} from "./components.js";
import {
  BREAKFAST_HUNGER_THRESHOLD,
  BREAKFAST_WINDOW_MINUTES,
  CONSTRUCTION_DEFS,
  COMMUTE_DISTANCE_FACTOR,
  COMMUTE_MARGIN_MINUTES,
  DINNER_HUNGER_THRESHOLD,
  DINNER_WINDOW_MINUTES,
  DRINK_DURATION_TICKS,
  DRINK_RESTORE,
  EAT_DURATION_TICKS,
  EAT_RESTORE_BAKERY,
  EAT_RESTORE_HOME,
  EAT_RESTORE_PACKED,
  EAT_RESTORE_TAVERN,
  EAT_THIRST_RESTORE,
  LUNCH_HUNGER_THRESHOLD,
  LUNCH_OUT_CHANCE,
  LUNCH_OUT_MAX_TILES,
  MEAL_EVENT_COOLDOWN_TICKS,
  MORNING_WASH_THRESHOLD,
  MORNING_WASH_WINDOW_MINUTES,
  NAP_RECOVER_ENERGY,
  REST_COOLDOWN_TICKS,
  REST_DURATION_TICKS,
  REST_ENERGY_THRESHOLD,
  RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD,
  RESIDENT_DISGUST_WASH_THRESHOLD,
  RESIDENT_FEAR_SAFE_THRESHOLD,
  RESIDENT_JOY_BOOST_THRESHOLD,
  RESIDENT_SADNESS_COMFORT_THRESHOLD,
  ROLE_DEFS,
  SHELTER_EVENT_COOLDOWN_TICKS,
  SHOP_CHANCE_PER_DAY,
  SHOP_DURATION_TICKS,
  SOCIAL_COMPANY_RADIUS,
  SOCIAL_EVENT_COOLDOWN_TICKS,
  URGENT_ENERGY,
  URGENT_HUNGER,
  URGENT_HYGIENE,
  URGENT_SOCIAL,
  URGENT_THIRST,
  WASH_DURATION_TICKS,
  WASH_RESTORE,
  WORK_EVENT_COOLDOWN_TICKS,
  isBadWeather,
  isHarshEnvironment,
  isWeekendDay,
  townTicks,
  weekdayForDay,
  type ActivityCode,
  type AiAction,
  type GoalCode,
  type RoleDef,
  type ShiftDef,
  type TemperatureBand,
  type TownPhase,
  type WeatherKind,
} from "./content.js";
import {
  advanceAlongPath,
  clearDestination,
  emitTownEvent,
  getSimPlace,
  isAtDestination,
  patchResidentNeeds,
  patchResidentState,
  setPathDestination,
  tileOfPosition,
  updateTownStats,
  type TownSim,
} from "./helpers.js";
import { nudgeEmotions } from "./emotions.js";
import { activeSites } from "./homes.js";
import {
  chooseDinnerVenue,
  chooseFromWeighted,
  chooseGenericLunchVenue,
  chooseWeightedPlace,
  residentPlaceWeight,
} from "./preferences.js";
import type { PlaceDef, TownMap } from "./map.js";
import { memoryPlaceBiasMap } from "./memory.js";
import {
  closeFriendIds,
  dynamicFriendIds,
  rivalIds,
} from "./relationships.js";
import {
  recordFavoritePlaceMemory,
  recordMealMemory,
  recordSharedMealBond,
  recordShelterMemory,
  recordWorkOrStudyMemory,
} from "./social-system.js";
import { hash32, hashString } from "./random.js";
import { isClinicOpen } from "./health.js";
import {
  conductShopping,
  consumeDrink,
  consumeMeal,
  householdFoodUnits,
  householdSize,
} from "./economy.js";
import { hasInteriorServiceCapacity } from "./interiors.js";
import {
  action,
  condition,
  selector,
  sequence,
  tickBehaviorTree,
  type BtNode,
  type BtStatus,
} from "./behavior-tree.js";

// ---------------------------------------------------------------------------
// Routines (pure schedule derivation)
// ---------------------------------------------------------------------------

export interface ResidentRoutine {
  roleDef: RoleDef;
  wakeMin: number;
  bedMin: number;
  breakfastStartMin: number;
  breakfastEndMin: number;
  /** Effective shift (or weekend shift) for today, or null on days off. */
  shift: ShiftDef | null;
  /** Effective school hours for today, or null (weekends / adults). */
  school: ShiftDef | null;
  lunchStartMin: number | null;
  lunchEndMin: number | null;
  dinnerStartMin: number;
  dinnerEndMin: number;
  socialWindows: ReadonlyArray<readonly [number, number]>;
  shopStartMin: number | null;
  shopEndMin: number | null;
  isWeekend: boolean;
}

export function inWindow(minute: number, start: number, end: number): boolean {
  if (start === end) return false;
  if (start < end) return minute >= start && minute < end;
  return minute >= start || minute < end;
}

function makeWindow(start: number, end: number): readonly [number, number] | null {
  const s = Math.max(0, Math.min(1439, Math.round(start)));
  const e = Math.max(0, Math.min(1440, Math.round(end)));
  return e > s ? ([s, e] as const) : null;
}

export function buildRoutine(
  info: ResidentInfoComponent,
  motion: ResidentMotionComponent,
  day: number,
): ResidentRoutine {
  const roleDef = ROLE_DEFS[info.role];
  const weekend = isWeekendDay(day);
  const wakeMin = roleDef.wakeMin + motion.wakeOffset;
  const bedMin = roleDef.bedMin + motion.bedOffset;
  const breakfastStartMin = wakeMin;
  const breakfastEndMin = wakeMin + BREAKFAST_WINDOW_MINUTES;

  let shift: ShiftDef | null = null;
  if (roleDef.category === "worker") {
    const raw = weekend ? roleDef.weekendShift : roleDef.shift;
    if (raw !== null) {
      const off = motion.shiftOffset;
      const startMin = Math.max(0, raw.startMin + off);
      const endMin = Math.min(1439, raw.endMin + off);
      if (endMin > startMin) {
        shift = {
          startMin,
          endMin,
          ...(raw.lunchStartMin !== undefined ? { lunchStartMin: raw.lunchStartMin } : {}),
          ...(raw.lunchEndMin !== undefined ? { lunchEndMin: raw.lunchEndMin } : {}),
        };
      }
    }
  }

  let school: ShiftDef | null = null;
  if (roleDef.school !== null && !weekend) {
    const s = roleDef.school;
    school = {
      startMin: s.startMin,
      endMin: s.endMin,
      ...(s.lunchStartMin !== undefined ? { lunchStartMin: s.lunchStartMin } : {}),
      ...(s.lunchEndMin !== undefined ? { lunchEndMin: s.lunchEndMin } : {}),
    };
  }

  const lunchSource = shift ?? school;
  const lunchStartMin = lunchSource?.lunchStartMin ?? null;
  const lunchEndMin = lunchSource?.lunchEndMin ?? null;

  const dinnerStartMin = roleDef.dinnerStartMin + (motion.wakeOffset % 11);
  const dinnerEndMin = dinnerStartMin + DINNER_WINDOW_MINUTES;

  // Free-time social windows.
  const windows: Array<readonly [number, number]> = [];
  const addWindow = (start: number, end: number): void => {
    const win = makeWindow(start, end);
    if (win !== null) windows.push(win);
  };
  if (roleDef.category === "retiree") {
    addWindow(9 * 60, 11 * 60 + 30);
    addWindow(14 * 60, 17 * 60);
    addWindow(18 * 60 + 30, bedMin - 40);
  } else if (roleDef.category === "child") {
    if (school !== null) {
      addWindow(school.endMin + 55, 17 * 60);
    } else {
      addWindow(10 * 60, 11 * 60 + 30);
      addWindow(14 * 60, 17 * 60);
    }
  } else if (roleDef.category === "student") {
    if (school !== null) {
      addWindow(school.endMin + 15, 18 * 60);
      addWindow(19 * 60, bedMin - 45);
    } else {
      addWindow(10 * 60, 12 * 60);
      addWindow(14 * 60, 18 * 60);
      addWindow(19 * 60, bedMin - 45);
    }
  } else {
    // worker
    if (shift !== null) {
      const afterWork = shift.endMin + 10;
      addWindow(afterWork, dinnerStartMin);
      addWindow(dinnerStartMin + DINNER_WINDOW_MINUTES, bedMin - 45);
    } else {
      addWindow(10 * 60, 12 * 60);
      addWindow(14 * 60, 18 * 60);
      addWindow(19 * 60, bedMin - 45);
    }
  }

  // Errand window: after work/school before dinner/social time, so early and
  // late shifts and clear/overcast afternoons can still run errands.
  let shopStartMin: number | null = null;
  let shopEndMin: number | null = null;
  const errandEnd = 17 * 60 + 45;
  if (roleDef.category === "worker") {
    if (shift !== null) {
      const start = Math.max(10 * 60, shift.endMin + 5);
      if (start + 20 < errandEnd) {
        shopStartMin = start;
        shopEndMin = errandEnd;
      }
    } else {
      shopStartMin = 10 * 60 + 30;
      shopEndMin = errandEnd;
    }
  } else if (roleDef.category === "retiree") {
    shopStartMin = 10 * 60;
    shopEndMin = errandEnd;
  } else if (roleDef.category === "student") {
    if (school !== null) {
      const start = Math.max(10 * 60, school.endMin + 10);
      if (start + 20 < errandEnd) {
        shopStartMin = start;
        shopEndMin = errandEnd;
      }
    } else {
      shopStartMin = 10 * 60;
      shopEndMin = errandEnd;
    }
  }

  return {
    roleDef,
    wakeMin,
    bedMin,
    breakfastStartMin,
    breakfastEndMin,
    shift,
    school,
    lunchStartMin,
    lunchEndMin,
    dinnerStartMin,
    dinnerEndMin,
    socialWindows: windows,
    shopStartMin,
    shopEndMin,
    isWeekend: weekend,
  };
}

// ---------------------------------------------------------------------------
// Brain context
// ---------------------------------------------------------------------------

export interface ResidentBrainContext {
  tick: number;
  world: World;
  sim: TownSim;
  gameCtx: GameContext;
  runtime: TownRuntimeComponent;
  eid: EntityId;
  info: ResidentInfoComponent;
  state: ResidentStateComponent;
  needs: ResidentNeedsComponent;
  preferences: ResidentPreferencesComponent;
  emotions: EmotionsComponent;
  motion: ResidentMotionComponent;
  directive: ResidentDirectiveComponent | null;
  /** Resident id -> entity id for the current tick (friends lookup). */
  residentById: ReadonlyMap<string, EntityId>;
  /** Optional persisted long-term components (populated by the resident system). */
  memories?: ResidentMemoryComponent | null;
  relationships?: ResidentRelationshipsComponent | null;
  skills?: ResidentSkillsComponent | null;
  day: number;
  minute: number;
  phase: TownPhase;
  weather: WeatherKind;
  /** Active hazard/season/health context (optional for direct brain tests). */
  hazard?: ActiveHazard | null;
  temperatureBand?: TemperatureBand;
  health?: ResidentHealthComponent | null;
  clinicAvailable?: boolean;
  routine: ResidentRoutine;
  /** Active construction site where this resident is assigned as a builder, if any. */
  constructionSiteId?: string | null;
  /** Active construction site ids excluded from general destination lists. */
  activeConstructionSiteIds?: readonly string[];
}

function activeConstructionSiteIds(ctx: ResidentBrainContext): readonly string[] {
  if (ctx.activeConstructionSiteIds !== undefined) return ctx.activeConstructionSiteIds;
  const ids = activeSites(ctx.world).map((site) => site.id);
  ctx.activeConstructionSiteIds = ids;
  return ids;
}

function isActiveConstructionPlace(ctx: ResidentBrainContext, placeId: string): boolean {
  return activeConstructionSiteIds(ctx).includes(placeId);
}

function currentTile(ctx: ResidentBrainContext): number {
  const transform = ctx.world.getTransform(ctx.eid);
  if (!transform) return ctx.sim.map.spawn.y * ctx.sim.map.width + ctx.sim.map.spawn.x;
  return tileOfPosition(ctx.sim.map, transform.x, transform.y);
}

function residentHash(ctx: ResidentBrainContext): number {
  return hashString(ctx.info.id);
}

function hashRoll(ctx: ResidentBrainContext, salt: number): number {
  return hash32(ctx.sim.seed, residentHash(ctx), ctx.day, salt) / 4294967296;
}

function setState(
  ctx: ResidentBrainContext,
  patch: Partial<ResidentStateComponent>,
): ResidentStateComponent {
  const brain = ctx.directive !== null ? "ai" : (patch.brain ?? ctx.state.brain);
  ctx.state = patchResidentState(ctx.world, ctx.eid, ctx.state, { ...patch, brain });
  return ctx.state;
}

function emitEvent(
  ctx: ResidentBrainContext,
  kind: string,
  cooldownTicks: number,
  text: string,
  extra?: Record<string, unknown>,
): boolean {
  return emitTownEvent(ctx.gameCtx, ctx.runtime, kind, cooldownTicks, text, extra);
}

function isInSleepWindow(ctx: ResidentBrainContext): boolean {
  const { minute } = ctx;
  return minute >= ctx.routine.bedMin || minute < ctx.routine.wakeMin;
}

function isNightPhase(ctx: ResidentBrainContext): boolean {
  return ctx.phase === "night";
}

function isOutdoorWorkplace(ctx: ResidentBrainContext): boolean {
  return ctx.routine.roleDef.outdoorWork;
}

/**
 * A shift/school window is active from `start - dynamicCommuteLead` until
 * `end`. The lead is computed from the resident's current tile distance to the
 * workplace (1 tile ~= 1 game minute at RESIDENT_STEP), and once a resident is
 * committed to the work/school/lunch goal they stay in the branch until `end`.
 */
function shiftIsActive(
  ctx: ResidentBrainContext,
  def: ShiftDef | null,
  placeId: string | null,
  goals: readonly GoalCode[],
): ShiftDef | null {
  if (def === null) return null;
  if (ctx.minute >= def.endMin) return null;
  if (goals.includes(ctx.state.goal)) return def;
  const place = getSimPlace(ctx.sim, placeId);
  if (!place) return null;
  const dist = tileDistance(ctx.sim.map, currentTile(ctx), place.door.y * ctx.sim.map.width + place.door.x);
  const lead = dist * COMMUTE_DISTANCE_FACTOR + COMMUTE_MARGIN_MINUTES;
  if (ctx.minute >= def.startMin - lead) return def;
  return null;
}

function activeShift(ctx: ResidentBrainContext): ShiftDef | null {
  return shiftIsActive(ctx, ctx.routine.shift, ctx.info.workplaceId, ["work", "lunch"]);
}

function activeSchool(ctx: ResidentBrainContext): ShiftDef | null {
  return shiftIsActive(ctx, ctx.routine.school, "school", ["school", "lunch"]);
}

function inLunchWindow(ctx: ResidentBrainContext): boolean {
  const { minute, routine } = ctx;
  if (routine.lunchStartMin === null || routine.lunchEndMin === null) return false;
  return minute >= routine.lunchStartMin && minute < routine.lunchEndMin;
}

function inBreakfastWindow(ctx: ResidentBrainContext): boolean {
  const { minute, routine } = ctx;
  return minute >= routine.breakfastStartMin && minute < routine.breakfastEndMin;
}

function inMorningWashWindow(ctx: ResidentBrainContext): boolean {
  const { minute, routine } = ctx;
  return minute >= routine.wakeMin && minute < routine.wakeMin + MORNING_WASH_WINDOW_MINUTES;
}

function needsMorningWash(ctx: ResidentBrainContext): boolean {
  return (
    inMorningWashWindow(ctx) &&
    ctx.motion.lastWashDay !== ctx.day &&
    ctx.needs.hygiene < MORNING_WASH_THRESHOLD
  );
}

function inGenericLunchWindow(ctx: ResidentBrainContext): boolean {
  return ctx.minute >= 720 && ctx.minute < 780;
}

function inDinnerWindow(ctx: ResidentBrainContext): boolean {
  const { minute, routine } = ctx;
  return minute >= routine.dinnerStartMin && minute < routine.dinnerEndMin;
}

function inSocialWindow(ctx: ResidentBrainContext): boolean {
  for (const [start, end] of ctx.routine.socialWindows) {
    if (ctx.minute >= start && ctx.minute < end) return true;
  }
  return false;
}

function workPlaceId(ctx: ResidentBrainContext): string | null {
  const shift = activeShift(ctx);
  if (shift === null) return null;
  return ctx.info.workplaceId;
}

function schoolPlaceId(ctx: ResidentBrainContext): string | null {
  return activeSchool(ctx) !== null ? "school" : null;
}

/** True while a scheduled activity normally happens indoors (weather-proof). */
export function scheduleIsIndoor(ctx: ResidentBrainContext): boolean {
  if (isInSleepWindow(ctx)) return true;
  if (needsMorningWash(ctx)) return true;
  if (inBreakfastWindow(ctx) && ctx.needs.hunger < BREAKFAST_HUNGER_THRESHOLD) return true;
  if (inDinnerWindow(ctx) && ctx.needs.hunger < DINNER_HUNGER_THRESHOLD) return true;
  const shift = activeShift(ctx);
  if (shift !== null && ctx.info.workplaceId !== null) {
    const place = getSimPlace(ctx.sim, ctx.info.workplaceId);
    return place?.kind === "building";
  }
  if (activeSchool(ctx) !== null) return true;
  if (inLunchWindow(ctx) && ctx.needs.hunger < LUNCH_HUNGER_THRESHOLD) {
    // Outdoor workers eat packed lunch at their outdoor workplace unless they
    // chose to walk to a nearby tavern/bakery.
    if (shift !== null && isOutdoorWorkplace(ctx) && !lunchIsOut(ctx)) return false;
    return true;
  }
  if (inGenericLunchWindow(ctx) && ctx.needs.hunger < LUNCH_HUNGER_THRESHOLD) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Place selection helpers (deterministic)
// ---------------------------------------------------------------------------

function tileDistance(map: TownMap, a: number, b: number): number {
  const ax = a % map.width;
  const ay = (a - ax) / map.width;
  const bx = b % map.width;
  const by = (b - bx) / map.width;
  return Math.hypot(ax - bx, ay - by);
}

function placeTile(map: TownMap, place: PlaceDef): number {
  return place.door.y * map.width + place.door.x;
}

function nearestPlace(
  ctx: ResidentBrainContext,
  candidates: readonly string[],
  fromTile: number = currentTile(ctx),
): PlaceDef | null {
  let best: PlaceDef | null = null;
  let bestDist = Infinity;
  for (const id of candidates) {
    if (isActiveConstructionPlace(ctx, id)) continue;
    const place = getSimPlace(ctx.sim, id);
    if (!place) continue;
    const dist = tileDistance(ctx.sim.map, fromTile, placeTile(ctx.sim.map, place));
    if (dist < bestDist) {
      bestDist = dist;
      best = place;
    }
  }
  return best;
}

function pickByHash(
  ctx: ResidentBrainContext,
  candidates: readonly string[],
  salt: number,
): string {
  const block = Math.floor(ctx.minute / 240);
  const index =
    hash32(ctx.sim.seed, residentHash(ctx), ctx.day, block, salt) % candidates.length;
  return candidates[index]!;
}

function nearestFoodPlace(ctx: ResidentBrainContext): string {
  const place = nearestPlace(ctx, ["home", "tavern", "bakery"]);
  return place?.id ?? "home";
}

function eatRestoreFor(placeId: string): number {
  if (placeId === "tavern") return EAT_RESTORE_TAVERN;
  if (placeId === "bakery") return EAT_RESTORE_BAKERY;
  return EAT_RESTORE_HOME;
}

/**
 * Public dining service capacity: tavern meals need a free seat and bakery
 * meals need a free counter slot; when full the resident falls back home.
 */
function mealPlaceWithCapacity(ctx: ResidentBrainContext, placeId: string): string {
  if (placeId === "tavern" && !hasInteriorServiceCapacity(ctx.world, "tavern", "seats", 1)) {
    return ctx.info.homeId;
  }
  if (placeId === "bakery" && !hasInteriorServiceCapacity(ctx.world, "bakery", "counters", 1)) {
    return ctx.info.homeId;
  }
  return placeId;
}

function lunchIsOut(ctx: ResidentBrainContext): boolean {
  const workplaceId = ctx.info.workplaceId;
  if (workplaceId === null) return false;
  const roll = hashRoll(ctx, 411);
  if (roll >= LUNCH_OUT_CHANCE) return false;
  const workplace = getSimPlace(ctx.sim, workplaceId);
  if (!workplace) return false;
  const wpTile = placeTile(ctx.sim.map, workplace);
  const out = nearestPlace(ctx, ["tavern", "bakery", "home"], wpTile);
  if (!out) return false;
  return tileDistance(ctx.sim.map, wpTile, placeTile(ctx.sim.map, out)) <= LUNCH_OUT_MAX_TILES;
}

function chooseLunchOutPlace(ctx: ResidentBrainContext): string | null {
  const workplaceId = ctx.info.workplaceId;
  if (workplaceId === null) return null;
  const workplace = getSimPlace(ctx.sim, workplaceId);
  if (!workplace) return null;
  const wpTile = placeTile(ctx.sim.map, workplace);
  const out = nearestPlace(ctx, ["tavern", "bakery", "home"], wpTile);
  if (!out) return null;
  if (tileDistance(ctx.sim.map, wpTile, placeTile(ctx.sim.map, out)) > LUNCH_OUT_MAX_TILES) {
    return null;
  }
  return out.id;
}

function resolveResidentPlaceId(ctx: ResidentBrainContext, placeId: string): string {
  return placeId === "home" ? ctx.info.homeId : placeId;
}

function awakePlacesForIds(ctx: ResidentBrainContext, ids: readonly string[]): string[] {
  const places: string[] = [];
  for (const friendId of ids) {
    const friendEid = ctx.residentById.get(friendId);
    if (friendEid === undefined || friendEid === ctx.eid) continue;
    const friendState = ctx.world.getComponent(friendEid, ResidentState);
    if (friendState === undefined) continue;
    if (friendState.activity === "commuting" || friendState.activity === "sleeping") continue;
    if (friendState.placeId === null) continue;
    if (isActiveConstructionPlace(ctx, friendState.placeId)) continue;
    if (!getSimPlace(ctx.sim, friendState.placeId)) continue;
    if (!places.includes(friendState.placeId)) places.push(friendState.placeId);
  }
  return places;
}

function friendAwakePlaces(ctx: ResidentBrainContext): string[] {
  const friendIds = dynamicFriendIds(ctx.relationships, ctx.preferences, 4);
  return awakePlacesForIds(ctx, friendIds);
}

function closeFriendAwakePlaces(ctx: ResidentBrainContext): string[] {
  return awakePlacesForIds(ctx, closeFriendIds(ctx.relationships, 4));
}

function rivalAwakePlaces(ctx: ResidentBrainContext): string[] {
  return awakePlacesForIds(ctx, rivalIds(ctx.relationships, 4));
}

function memoryBiasMap(ctx: ResidentBrainContext): Map<string, number> | undefined {
  if (
    ctx.memories === undefined ||
    ctx.memories === null ||
    ctx.memories.memories.length === 0
  ) {
    return undefined;
  }
  return memoryPlaceBiasMap(ctx.memories, ctx.tick);
}

function isFavoriteMealPlace(ctx: ResidentBrainContext, placeId: string): boolean {
  const fav = ctx.preferences.favoriteMealVenue;
  if (fav === "home") return placeId === ctx.info.homeId;
  return placeId === fav;
}

function socialSaturationThreshold(ctx: ResidentBrainContext): number {
  let threshold = ctx.preferences.trait === "socialite" ? 96 : 92;
  if (ctx.emotions.joy >= RESIDENT_JOY_BOOST_THRESHOLD) threshold = Math.min(98, threshold + 2);
  return threshold;
}

function uniqueValidPlaces(
  ctx: ResidentBrainContext,
  candidates: readonly string[],
): string[] {
  const out: string[] = [];
  for (const raw of candidates) {
    const placeId = resolveResidentPlaceId(ctx, raw);
    if (out.includes(placeId)) continue;
    if (isActiveConstructionPlace(ctx, placeId)) continue;
    if (!getSimPlace(ctx.sim, placeId)) continue;
    out.push(placeId);
  }
  return out;
}

function chooseSocialPlace(ctx: ResidentBrainContext): string {
  const category = ctx.routine.roleDef.category;
  let base: readonly string[];
  if (category === "retiree") {
    base = ["plaza", "pond", "tavern", "orchard", "library", "home"];
  } else if (category === "child") {
    base = ["plaza", "orchard", "pond", "home"];
  } else if (category === "student") {
    base = ["plaza", "tavern", "pond", "orchard", "library"];
  } else {
    base = ["plaza", "tavern", "pond", "orchard", "home", "market"];
  }
  const friendPlaces = friendAwakePlaces(ctx);
  const rivalPlaces = rivalAwakePlaces(ctx);
  const candidates = uniqueValidPlaces(ctx, [
    ...base,
    ctx.preferences.favoriteSocialPlace,
    ...friendPlaces,
  ]);
  if (candidates.length === 0) return "plaza";
  const block = Math.floor(ctx.minute / 240);
  const roll = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, block, 512) / 4294967296;
  return chooseWeightedPlace(
    candidates,
    ctx.preferences,
    {
      kind: "social",
      weather: ctx.weather,
      emotions: ctx.emotions,
      friendPlaces,
      rivalPlaces,
      memoryPlaceBias: memoryBiasMap(ctx),
      homePlaceId: ctx.info.homeId,
      constructionSiteIds: activeConstructionSiteIds(ctx),
    },
    roll,
  );
}

function chooseLeisurePlace(ctx: ResidentBrainContext): string {
  const category = ctx.routine.roleDef.category;
  let base: readonly string[];
  if (ctx.emotions.anger >= RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD) {
    // Angry residents prefer quiet places over crowded venues.
    base = ["home", "library", "pond"];
  } else if (category === "retiree") {
    base = ["pond", "orchard", "library", "plaza", "home", "north-meadow", "fishery"];
  } else if (category === "child") {
    base = ["plaza", "orchard", "pond", "home", "south-grove"];
  } else if (category === "student") {
    base = ["plaza", "library", "pond", "orchard", "home", "south-grove"];
  } else {
    base = ["plaza", "pond", "orchard", "library", "home", "tavern", "market", "fishery", "north-meadow"];
  }
  const friendPlaces = friendAwakePlaces(ctx);
  const rivalPlaces = rivalAwakePlaces(ctx);
  const candidates = uniqueValidPlaces(ctx, [
    ...base,
    ctx.preferences.favoriteLeisurePlace,
    ...friendPlaces,
  ]);
  if (candidates.length === 0) return "plaza";
  const placeCtx = {
    kind: "leisure" as const,
    weather: ctx.weather,
    emotions: ctx.emotions,
    friendPlaces,
    rivalPlaces,
    memoryPlaceBias: memoryBiasMap(ctx),
    homePlaceId: ctx.info.homeId,
    constructionSiteIds: activeConstructionSiteIds(ctx),
  };
  const weights = candidates.map((placeId) => residentPlaceWeight(placeId, ctx.preferences, placeCtx));
  // Wind down at home in the ~2 hours before bed.
  if (ctx.minute >= ctx.routine.bedMin - 120 && ctx.minute < ctx.routine.bedMin) {
    for (let i = 0; i < candidates.length; i += 1) {
      weights[i] = candidates[i] === ctx.info.homeId ? weights[i]! * 3 : weights[i]! * 0.3;
    }
  }
  const block = Math.floor(ctx.minute / 240);
  const roll = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, block, 513) / 4294967296;
  return chooseFromWeighted(candidates, weights, roll);
}

function chooseComfortPlace(ctx: ResidentBrainContext): string {
  if (ctx.minute >= ctx.routine.bedMin - 90 && ctx.minute < ctx.routine.bedMin) {
    return ctx.info.homeId;
  }
  const closePlaces = closeFriendAwakePlaces(ctx);
  if (closePlaces.length > 0) return closePlaces[0]!;
  const favorite = resolveResidentPlaceId(ctx, ctx.preferences.favoriteLeisurePlace);
  return getSimPlace(ctx.sim, favorite) && !isActiveConstructionPlace(ctx, favorite)
    ? favorite
    : ctx.info.homeId;
}

/**
 * Bad-weather shelter venue: children go home; students go to the library;
 * adults/retirees/workers head to the nearest indoor social venue (tavern or
 * library), preferring a favorite social venue if it is close. `sheltering` at
 * a social venue counts as socializing for needs and encounter events.
 */
function chooseShelterPlace(ctx: ResidentBrainContext): string {
  const category = ctx.routine.roleDef.category;
  if (category === "child") return ctx.info.homeId;
  if (category === "student") return "library";
  const nearest = nearestPlace(ctx, ["tavern", "library"]);
  const favorite = ctx.preferences.favoriteSocialPlace;
  if (
    (favorite === "tavern" || favorite === "library") &&
    !isActiveConstructionPlace(ctx, favorite)
  ) {
    const favPlace = getSimPlace(ctx.sim, favorite);
    if (favPlace && nearest) {
      const from = currentTile(ctx);
      const favDist = tileDistance(ctx.sim.map, from, placeTile(ctx.sim.map, favPlace));
      const nearDist = tileDistance(ctx.sim.map, from, placeTile(ctx.sim.map, nearest));
      if (favDist <= nearDist + 14) return favorite;
    }
  }
  return nearest?.id ?? ctx.info.homeId;
}

// ---------------------------------------------------------------------------
// Movement / travel actions
// ---------------------------------------------------------------------------

type TravelStatus = "arrived" | "moving" | "unreachable";

function goToPlace(ctx: ResidentBrainContext, placeId: string): TravelStatus {
  const place = getSimPlace(ctx.sim, placeId);
  if (!place) return "unreachable";
  const target = place.door.y * ctx.sim.map.width + place.door.x;
  const from = currentTile(ctx);
  const ok = setPathDestination(ctx.sim, ctx.motion, from, target, `place:${placeId}`);
  if (!ok) return "unreachable";
  return isAtDestination(ctx.motion) ? "arrived" : "moving";
}

function travelToPlace(
  ctx: ResidentBrainContext,
  placeId: string,
  goal: GoalCode,
  onArriveActivity: ActivityCode,
  brain: "bt" | "ai" = "bt",
): { status: TravelStatus; place: PlaceDef | null } {
  const place = getSimPlace(ctx.sim, placeId);
  if (!place) return { status: "unreachable", place: null };
  const travel = goToPlace(ctx, placeId);
  if (travel === "unreachable") return { status: "unreachable", place };
  if (travel === "arrived") {
    setState(ctx, {
      activity: onArriveActivity,
      goal,
      placeId,
      indoor: place.kind === "building" && place.type !== "construction",
      brain,
    });
    return { status: "arrived", place };
  }
  setState(ctx, {
    activity: "commuting",
    goal,
    placeId,
    indoor: false,
    brain,
  });
  return { status: "moving", place };
}

function startBusy(
  ctx: ResidentBrainContext,
  activity: ActivityCode,
  ticks: number,
): void {
  ctx.motion.busyUntilTick = ctx.tick + ticks;
  ctx.motion.busyAction = activity;
}

function recordMealEvent(ctx: ResidentBrainContext, goal: GoalCode, placeName: string): void {
  const label =
    goal === "breakfast"
      ? "is having breakfast"
      : goal === "lunch"
        ? "is having lunch"
        : goal === "dinner"
          ? "is having dinner"
          : "is eating";
  emitEvent(
    ctx,
    "meal",
    MEAL_EVENT_COOLDOWN_TICKS,
    `${ctx.info.name} ${label} at ${placeName}.`,
    { residentId: ctx.info.id, residentName: ctx.info.name, placeId: ctx.state.placeId },
  );
  const placeId = ctx.state.placeId;
  if (placeId !== null) {
    recordMealMemory(
      ctx.world,
      ctx.eid,
      placeId,
      ctx.tick,
      isFavoriteMealPlace(ctx, placeId),
      goal === "dinner",
    );
    recordSharedMealBond(ctx.world, ctx.eid, ctx.info, placeId, ctx.tick);
  }
}

function incrementMeals(ctx: ResidentBrainContext): void {
  const worldEid = ctx.world.findByKind("world")[0]!;
  const current = ctx.world.getComponent(worldEid, TownStats);
  if (current) updateTownStats(ctx.world, { meals: current.meals + 1 });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function eatAtPlace(
  ctx: ResidentBrainContext,
  placeId: string,
  goal: GoalCode,
  restore: number,
  brain: "bt" | "ai" = "bt",
  mealFlagDay: boolean = false,
): BtStatus {
  const { status, place } = travelToPlace(ctx, placeId, goal, "eating", brain);
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  if (mealFlagDay) {
    if (goal === "breakfast") ctx.motion.lastBreakfastDay = ctx.day;
    else if (goal === "lunch") ctx.motion.lastLunchDay = ctx.day;
    else if (goal === "dinner") ctx.motion.lastDinnerDay = ctx.day;
  }
  const mealEconomy = consumeMeal(ctx.world, ctx.sim, ctx.eid, ctx.info, placeId);
  const needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
    hunger: ctx.needs.hunger + restore,
    thirst: ctx.needs.thirst + EAT_THIRST_RESTORE,
  });
  ctx.needs = needs;
  let updatedNeeds = needs;
  if (placeId === "tavern") {
    updatedNeeds = patchResidentNeeds(ctx.world, ctx.eid, updatedNeeds, {
      social: updatedNeeds.social + 5,
    });
  }
  if (isFavoriteMealPlace(ctx, placeId)) {
    updatedNeeds = patchResidentNeeds(ctx.world, ctx.eid, updatedNeeds, {
      social: updatedNeeds.social + 4,
    });
    ctx.emotions = nudgeEmotions(ctx.world, ctx.eid, ctx.emotions, { joy: 6, sadness: -2 });
  }
  if (mealEconomy.paid > 0) {
    ctx.emotions = nudgeEmotions(ctx.world, ctx.eid, ctx.emotions, { joy: 2, sadness: -1 });
  }
  ctx.needs = updatedNeeds;
  startBusy(ctx, "eating", EAT_DURATION_TICKS);
  incrementMeals(ctx);
  recordMealEvent(ctx, goal, place.name);
  return "running";
}

// ---------------------------------------------------------------------------
// Resident behavior tree
// ---------------------------------------------------------------------------

const actionSleep: BtNode<ResidentBrainContext> = action("sleep-at-home", (ctx) => {
  const { status } = travelToPlace(ctx, ctx.info.homeId, "sleep", "sleeping");
  if (status === "unreachable") return "failure";
  return "running";
});

const actionUrgentEat: BtNode<ResidentBrainContext> = action("urgent-eat", (ctx) => {
  // During the sleep window residents snack at home instead of walking out.
  const placeId = isInSleepWindow(ctx) ? ctx.info.homeId : nearestFoodPlace(ctx);
  return eatAtPlace(ctx, placeId, "eat", eatRestoreFor(placeId));
});

const actionUrgentDrink: BtNode<ResidentBrainContext> = action("drink", (ctx) => {
  // At night residents drink at home; daytime picks the nearest water source.
  const place = isInSleepWindow(ctx) ? null : nearestPlace(ctx, ["home", "well", "tavern"]);
  const placeId = isInSleepWindow(ctx) ? ctx.info.homeId : (place?.id ?? "home");
  const { status, place: arrived } = travelToPlace(ctx, placeId, "drink", "drinking");
  if (status === "unreachable" || arrived === null) return "failure";
  if (status === "moving") return "running";
  if (placeId === "tavern") {
    consumeDrink(ctx.world, ctx.sim, ctx.eid, ctx.info, placeId);
  }
  const needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
    thirst: ctx.needs.thirst + DRINK_RESTORE,
    ...(placeId === "tavern" ? { social: ctx.needs.social + 3 } : {}),
  });
  ctx.needs = needs;
  startBusy(ctx, "drinking", DRINK_DURATION_TICKS);
  return "running";
});

const actionWash: BtNode<ResidentBrainContext> = action("wash", (ctx) => {
  const { status, place } = travelToPlace(ctx, ctx.info.homeId, "wash", "washing");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  ctx.needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
    hygiene: ctx.needs.hygiene + WASH_RESTORE,
  });
  ctx.motion.lastWashDay = ctx.day;
  ctx.emotions = nudgeEmotions(ctx.world, ctx.eid, ctx.emotions, { disgust: -20, joy: 2 });
  startBusy(ctx, "washing", WASH_DURATION_TICKS);
  return "running";
});

const actionSocialize: BtNode<ResidentBrainContext> = action("socialize", (ctx) => {
  const beforeActivity = ctx.state.activity;
  const beforePlace = ctx.state.placeId;
  const placeId = chooseSocialPlace(ctx);
  const { status } = travelToPlace(ctx, placeId, "socialize", "socializing");
  if (status === "unreachable") return "failure";
  if (status === "arrived" && (beforeActivity !== "socializing" || beforePlace !== placeId)) {
    const favoriteSocial = resolveResidentPlaceId(ctx, ctx.preferences.favoriteSocialPlace);
    if (placeId === favoriteSocial) {
      recordFavoritePlaceMemory(ctx.world, ctx.eid, placeId, ctx.tick, "social", true);
    }
  }
  return "running";
});

const actionShelter: BtNode<ResidentBrainContext> = action("shelter", (ctx) => {
  const placeId = chooseShelterPlace(ctx);
  const wasSheltering = ctx.state.activity === "sheltering" && ctx.state.goal === "shelter";
  const { status, place } = travelToPlace(ctx, placeId, "shelter", "sheltering");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "arrived" && !wasSheltering) {
    const hazard = ctx.hazard ?? null;
    const weatherKey =
      hazard !== null
        ? hazard.severity >= 2
          ? "storm"
          : "rain"
        : ctx.weather;
    recordShelterMemory(ctx.world, ctx.eid, placeId, ctx.tick, weatherKey);
    if (
      ctx.tick - ctx.motion.lastShelterEventTick >= SHELTER_EVENT_COOLDOWN_TICKS
    ) {
      const reason = hazard !== null ? hazard.kind : ctx.weather;
      const emitted = emitEvent(
        ctx,
        "shelter",
        SHELTER_EVENT_COOLDOWN_TICKS,
        `${ctx.info.name} took shelter at ${place.name} from the ${reason}.`,
        {
          residentId: ctx.info.id,
          residentName: ctx.info.name,
          placeId,
          ...(hazard !== null ? { hazard: hazard.kind } : {}),
        },
      );
      if (emitted) ctx.motion.lastShelterEventTick = ctx.tick;
    }
  }
  return "running";
});

const actionBreakfast: BtNode<ResidentBrainContext> = action("breakfast", (ctx) => {
  return eatAtPlace(ctx, ctx.info.homeId, "breakfast", EAT_RESTORE_HOME, "bt", true);
});

function activeConstructionSite(ctx: ResidentBrainContext): string | null {
  const siteId = ctx.constructionSiteId ?? null;
  if (siteId === null) return null;
  const def = CONSTRUCTION_DEFS.house;
  if (ctx.minute < def.workStartMinute || ctx.minute >= def.workEndMinute) return null;
  const place = getSimPlace(ctx.sim, siteId);
  if (place === undefined || place.type !== "construction") return null;
  return siteId;
}

const actionBuildSite: BtNode<ResidentBrainContext> = action("build-site", (ctx) => {
  const siteId = activeConstructionSite(ctx);
  if (siteId === null) return "failure";
  const { status } = travelToPlace(ctx, siteId, "build", "building");
  if (status === "unreachable") return "failure";
  if (status === "arrived" && ctx.state.indoor) {
    setState(ctx, { indoor: false });
  }
  return "running";
});

const actionWorkOrSchool: BtNode<ResidentBrainContext> = action("work-or-school", (ctx) => {
  const isSchool = activeSchool(ctx) !== null && activeShift(ctx) === null;
  const workplaceId = isSchool ? "school" : ctx.info.workplaceId;
  if (workplaceId === null) return "failure";
  const goal: GoalCode = isSchool ? "school" : "work";
  const activity: ActivityCode = isSchool ? "studying" : "working";
  const beforeActivity = ctx.state.activity;
  const beforePlace = ctx.state.placeId;
  const { status, place } = travelToPlace(ctx, workplaceId, goal, activity);
  if (status === "unreachable" || place === null) return "failure";
  if (status === "arrived") {
    if (beforeActivity !== activity || beforePlace !== workplaceId) {
      emitEvent(
        ctx,
        "work",
        WORK_EVENT_COOLDOWN_TICKS,
        isSchool
          ? `${ctx.info.name} is at ${place.name}.`
          : `${ctx.info.name} started a shift at ${place.name}.`,
        { residentId: ctx.info.id, residentName: ctx.info.name, placeId: workplaceId },
      );
      recordWorkOrStudyMemory({
        world: ctx.world,
        eid: ctx.eid,
        info: ctx.info,
        kind: isSchool ? "study" : "work",
        placeId: workplaceId,
        tick: ctx.tick,
        prefs: ctx.preferences,
        skills: ctx.skills,
        emotions: ctx.emotions,
      });
    }
  }
  return "running";
});

const actionLunch: BtNode<ResidentBrainContext> = action("lunch", (ctx) => {
  const isSchool = activeSchool(ctx) !== null && activeShift(ctx) === null;
  const workplaceId = isSchool ? "school" : ctx.info.workplaceId;
  if (workplaceId === null) return "failure";
  let outPlaceId = isSchool ? null : lunchIsOut(ctx) ? chooseLunchOutPlace(ctx) : null;
  if (outPlaceId !== null) {
    const withCapacity = mealPlaceWithCapacity(ctx, outPlaceId);
    // A full tavern/bakery means packed lunch at the workplace instead.
    outPlaceId = withCapacity === ctx.info.homeId && outPlaceId !== "home" ? null : withCapacity;
  }
  if (outPlaceId !== null) {
    return eatAtPlace(ctx, outPlaceId, "lunch", eatRestoreFor(outPlaceId), "bt", true);
  }
  const { status, place } = travelToPlace(ctx, workplaceId, "lunch", "eating");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  ctx.motion.lastLunchDay = ctx.day;
  consumeMeal(ctx.world, ctx.sim, ctx.eid, ctx.info, ctx.info.homeId);
  ctx.needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
    hunger: ctx.needs.hunger + EAT_RESTORE_PACKED,
  });
  startBusy(ctx, "eating", EAT_DURATION_TICKS);
  incrementMeals(ctx);
  recordMealEvent(ctx, "lunch", place.name);
  return "running";
});

const actionGenericLunch: BtNode<ResidentBrainContext> = action("lunch-out", (ctx) => {
  let placeId: string;
  if (ctx.state.goal === "lunch" && ctx.state.placeId !== null) {
    placeId = ctx.state.placeId;
  } else {
    const venue = chooseGenericLunchVenue(
      ctx.preferences,
      ctx.routine.roleDef.category === "child",
      hashRoll(ctx, 421),
    );
    const desired = venue === "tavern" ? "tavern" : venue === "bakery" ? "bakery" : ctx.info.homeId;
    placeId = mealPlaceWithCapacity(ctx, desired);
  }
  return eatAtPlace(ctx, placeId, "lunch", eatRestoreFor(placeId), "bt", true);
});

const actionDinner: BtNode<ResidentBrainContext> = action("dinner", (ctx) => {
  let placeId: string;
  if (ctx.state.goal === "dinner" && ctx.state.placeId !== null) {
    placeId = ctx.state.placeId;
  } else {
    const venue = chooseDinnerVenue(ctx.preferences, ctx.routine.roleDef, hashRoll(ctx, 431));
    const desired = venue === "tavern" ? "tavern" : venue === "bakery" ? "bakery" : ctx.info.homeId;
    placeId = mealPlaceWithCapacity(ctx, desired);
  }
  return eatAtPlace(ctx, placeId, "dinner", eatRestoreFor(placeId), "bt", true);
});

const actionShop: BtNode<ResidentBrainContext> = action("errands", (ctx) => {
  let placeId: string;
  const householdFood = householdFoodUnits(ctx.world, ctx.info.homeId);
  const homeMembers = householdSize(ctx.world, ctx.info.homeId);
  if (householdFood < homeMembers * 3.5) {
    // Low pantry: prioritize grocery venues (shop/market) over tailor/bakery.
    placeId = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, 442) % 2 === 0 ? "shop" : "market";
  } else {
    const index = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, 441) % 4;
    const candidates = ["shop", "market", "bakery", "tailor"] as const;
    placeId = candidates[index]!;
  }
  if (!getSimPlace(ctx.sim, placeId)) placeId = "shop";
  const { status, place } = travelToPlace(ctx, placeId, "shop", "shopping");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  ctx.motion.lastShopDay = ctx.day;
  const shopping = conductShopping(ctx.world, ctx.sim, ctx.eid, ctx.info, placeId, ctx.day);
  if (shopping.major !== null) {
    ctx.emotions = nudgeEmotions(ctx.world, ctx.eid, ctx.emotions, { joy: 2 });
    emitEvent(
      ctx,
      "purchase",
      townTicks(240),
      shopping.major === "clothes"
        ? `${ctx.info.name} bought new clothes at ${place.name}.`
        : `${ctx.info.name} bought furniture at ${place.name}.`,
      {
        residentId: ctx.info.id,
        residentName: ctx.info.name,
        placeId,
        item: shopping.major,
        spent: shopping.totalSpent,
      },
    );
  }
  startBusy(ctx, "shopping", SHOP_DURATION_TICKS);
  return "running";
});

const actionRest: BtNode<ResidentBrainContext> = action("rest-at-home", (ctx) => {
  const { status, place } = travelToPlace(ctx, ctx.info.homeId, "rest", "resting");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  ctx.motion.lastRestTick = ctx.tick;
  startBusy(ctx, "resting", REST_DURATION_TICKS);
  return "running";
});

function activeSymptomaticIllness(ctx: ResidentBrainContext) {
  const health = ctx.health ?? null;
  if (health === null || health.illness === null) return null;
  if (ctx.day < health.illness.symptomDay || ctx.day > health.illness.endDay) return null;
  return health.illness;
}

function needsClinicVisit(ctx: ResidentBrainContext): boolean {
  const illness = activeSymptomaticIllness(ctx);
  if (illness === null || illness.treated) return false;
  if (ctx.clinicAvailable === false) return false;
  // Already resting at the clinic: stay until treated.
  if (
    ctx.state.placeId === "clinic" &&
    ctx.state.indoor &&
    (ctx.state.activity === "resting" || ctx.state.activity === "sleeping")
  ) {
    return true;
  }
  if (!isClinicOpen(ctx.minute, weekdayForDay(ctx.day))) return false;
  if (ctx.state.goal === "rest" && ctx.state.placeId === "clinic") return true;
  return illness.severity >= 2 || ctx.day > illness.symptomDay;
}

const actionClinic: BtNode<ResidentBrainContext> = action("clinic-visit", (ctx) => {
  const { status } = travelToPlace(ctx, "clinic", "rest", "resting");
  if (status === "unreachable") return "failure";
  return "running";
});

const actionIllnessRest: BtNode<ResidentBrainContext> = action("illness-rest", (ctx) => {
  const { status, place } = travelToPlace(ctx, ctx.info.homeId, "rest", "resting");
  if (status === "unreachable" || place === null) return "failure";
  if (status === "moving") return "running";
  ctx.motion.lastRestTick = ctx.tick;
  startBusy(ctx, "resting", REST_DURATION_TICKS);
  return "running";
});

const actionCalmAtHome: BtNode<ResidentBrainContext> = action("fear-calm-at-home", (ctx) => {
  const { status } = travelToPlace(ctx, ctx.info.homeId, "leisure", "leisure");
  if (status === "unreachable") return "failure";
  return "running";
});

const actionComfort: BtNode<ResidentBrainContext> = action("sadness-comfort", (ctx) => {
  const beforeActivity = ctx.state.activity;
  const beforePlace = ctx.state.placeId;
  const placeId = chooseComfortPlace(ctx);
  const primary = travelToPlace(ctx, placeId, "leisure", "leisure");
  if (primary.status !== "unreachable") {
    if (primary.status === "arrived" && (beforeActivity !== "leisure" || beforePlace !== placeId)) {
      const favoriteLeisure = resolveResidentPlaceId(ctx, ctx.preferences.favoriteLeisurePlace);
      if (placeId === favoriteLeisure) {
        recordFavoritePlaceMemory(ctx.world, ctx.eid, placeId, ctx.tick, "leisure", true);
      }
    }
    return "running";
  }
  const fallback = travelToPlace(ctx, ctx.info.homeId, "leisure", "leisure");
  if (fallback.status === "unreachable") return "failure";
  return "running";
});

const actionLeisure: BtNode<ResidentBrainContext> = action("leisure", (ctx) => {
  const beforeActivity = ctx.state.activity;
  const beforePlace = ctx.state.placeId;
  const placeId = chooseLeisurePlace(ctx);
  const { status } = travelToPlace(ctx, placeId, "leisure", "leisure");
  if (status === "unreachable") return "failure";
  if (status === "arrived" && (beforeActivity !== "leisure" || beforePlace !== placeId)) {
    const favoriteLeisure = resolveResidentPlaceId(ctx, ctx.preferences.favoriteLeisurePlace);
    if (placeId === favoriteLeisure) {
      recordFavoritePlaceMemory(ctx.world, ctx.eid, placeId, ctx.tick, "leisure", true);
    }
  }
  return "running";
});

const actionWander: BtNode<ResidentBrainContext> = action("wander", (ctx) => {
  const block = Math.floor(ctx.minute / 120);
  const candidates = ["plaza", "pond", "orchard", "home"] as const;
  const idx = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, block, 452) % candidates.length;
  const rawPlaceId = candidates[idx]!;
  const placeId = isActiveConstructionPlace(ctx, rawPlaceId) ? "plaza" : rawPlaceId;
  const { status } = travelToPlace(ctx, placeId, "wander", "wandering");
  if (status === "unreachable") return "failure";
  return "running";
});

/** The shared reactive behavior tree used by every BT-driven resident. */
export const RESIDENT_BEHAVIOR_TREE: BtNode<ResidentBrainContext> = selector(
  [
    sequence(
      [
        condition("urgent-hunger", (ctx) => ctx.needs.hunger <= URGENT_HUNGER),
        actionUrgentEat,
      ],
      "urgent-hunger-branch",
    ),
    sequence(
      [
        condition("urgent-thirst", (ctx) => ctx.needs.thirst <= URGENT_THIRST),
        actionUrgentDrink,
      ],
      "urgent-thirst-branch",
    ),
    sequence(
      [
        condition(
          "sleep-window-or-nap",
          (ctx) =>
            isInSleepWindow(ctx) ||
            (ctx.state.goal === "sleep" &&
              ctx.state.activity === "sleeping" &&
              ctx.needs.energy < NAP_RECOVER_ENERGY) ||
            ctx.needs.energy <= URGENT_ENERGY,
        ),
        actionSleep,
      ],
      "sleep-branch",
    ),
    sequence(
      [
        condition(
          "urgent-hygiene",
          (ctx) =>
            ctx.needs.hygiene <= URGENT_HYGIENE ||
            ctx.emotions.disgust >= RESIDENT_DISGUST_WASH_THRESHOLD,
        ),
        actionWash,
      ],
      "hygiene-branch",
    ),
    sequence(
      [
        condition(
          "urgent-social",
          (ctx) =>
            ctx.needs.social <= URGENT_SOCIAL &&
            !isNightPhase(ctx) &&
            !isInSleepWindow(ctx) &&
            !isBadWeather(ctx.weather) &&
            ctx.emotions.anger < RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD &&
            ctx.emotions.fear < RESIDENT_FEAR_SAFE_THRESHOLD,
        ),
        actionSocialize,
      ],
      "urgent-social-branch",
    ),
    sequence(
      [
        condition(
          "high-fear",
          (ctx) => ctx.emotions.fear >= RESIDENT_FEAR_SAFE_THRESHOLD,
        ),
        actionCalmAtHome,
      ],
      "fear-branch",
    ),
    sequence(
      [
        condition("illness-clinic", (ctx) => needsClinicVisit(ctx)),
        actionClinic,
      ],
      "illness-clinic-branch",
    ),
    sequence(
      [
        condition(
          "illness-rest",
          (ctx) => activeSymptomaticIllness(ctx) !== null,
        ),
        actionIllnessRest,
      ],
      "illness-rest-branch",
    ),
    sequence(
      [
        condition(
          "harsh-environment-outdoors",
          (ctx) =>
            isHarshEnvironment(
              ctx.weather,
              (ctx.hazard ?? null)?.kind ?? null,
              ctx.temperatureBand ?? "mild",
            ) && !scheduleIsIndoor(ctx),
        ),
        actionShelter,
      ],
      "weather-branch",
    ),
    sequence(
      [
        condition("morning-wash", (ctx) => needsMorningWash(ctx)),
        actionWash,
      ],
      "morning-wash-branch",
    ),
    sequence(
      [
        condition(
          "breakfast",
          (ctx) =>
            ctx.motion.lastBreakfastDay !== ctx.day &&
            ((inBreakfastWindow(ctx) && ctx.needs.hunger < BREAKFAST_HUNGER_THRESHOLD) ||
              ctx.state.goal === "breakfast"),
        ),
        actionBreakfast,
      ],
      "breakfast-branch",
    ),
    sequence(
      [
        condition("construction-site", (ctx) => activeConstructionSite(ctx) !== null),
        actionBuildSite,
      ],
      "construction-branch",
    ),
    sequence(
      [
        condition(
          "work-or-school",
          (ctx) =>
            activeShift(ctx) !== null || activeSchool(ctx) !== null,
        ),
        selector(
          [
            sequence(
              [
                condition(
                  "lunch-break",
                  (ctx) =>
                    ctx.motion.lastLunchDay !== ctx.day &&
                    ((inLunchWindow(ctx) && ctx.needs.hunger < LUNCH_HUNGER_THRESHOLD) ||
                      ctx.state.goal === "lunch"),
                ),
                actionLunch,
              ],
              "lunch-break-branch",
            ),
            actionWorkOrSchool,
          ],
          "work-lunch-selector",
        ),
      ],
      "work-branch",
    ),
    sequence(
      [
        condition(
          "lunch",
          (ctx) =>
            ctx.motion.lastLunchDay !== ctx.day &&
            ((inGenericLunchWindow(ctx) && ctx.needs.hunger < LUNCH_HUNGER_THRESHOLD) ||
              ctx.state.goal === "lunch") &&
            activeShift(ctx) === null &&
            activeSchool(ctx) === null,
        ),
        actionGenericLunch,
      ],
      "lunch-branch",
    ),
    sequence(
      [
        condition(
          "dinner",
          (ctx) =>
            ctx.motion.lastDinnerDay !== ctx.day &&
            ((inDinnerWindow(ctx) && ctx.needs.hunger < DINNER_HUNGER_THRESHOLD) ||
              ctx.state.goal === "dinner"),
        ),
        actionDinner,
      ],
      "dinner-branch",
    ),
    sequence(
      [
        condition(
          "errands",
          (ctx) =>
            shouldShop(ctx),
        ),
        actionShop,
      ],
      "errands-branch",
    ),
    sequence(
      [
        condition(
          "sadness-comfort",
          (ctx) =>
            ctx.emotions.sadness >= RESIDENT_SADNESS_COMFORT_THRESHOLD &&
            !isInSleepWindow(ctx) &&
            ctx.emotions.fear < RESIDENT_FEAR_SAFE_THRESHOLD,
        ),
        actionComfort,
      ],
      "comfort-branch",
    ),
    sequence(
      [
        condition(
          "social-window",
          (ctx) =>
            inSocialWindow(ctx) &&
            ctx.needs.social < socialSaturationThreshold(ctx) &&
            !isBadWeather(ctx.weather) &&
            ctx.emotions.anger < RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD &&
            ctx.emotions.fear < RESIDENT_FEAR_SAFE_THRESHOLD,
        ),
        actionSocialize,
      ],
      "social-branch",
    ),
    sequence(
      [
        condition(
          "daytime-rest",
          (ctx) =>
            !isInSleepWindow(ctx) &&
            ctx.minute < ctx.routine.bedMin - 60 &&
            ctx.needs.energy < REST_ENERGY_THRESHOLD &&
            ctx.tick - ctx.motion.lastRestTick >= REST_COOLDOWN_TICKS,
        ),
        actionRest,
      ],
      "rest-branch",
    ),
    actionLeisure,
    actionWander,
  ],
  "resident-root",
);

export function shouldShop(ctx: ResidentBrainContext): boolean {
  const { routine, minute } = ctx;
  if (routine.shopStartMin === null || routine.shopEndMin === null) return false;
  if (routine.roleDef.category === "child") return false;
  if (ctx.emotions.anger >= RESIDENT_ANGER_AVOID_SOCIAL_THRESHOLD) return false;
  if (minute < routine.shopStartMin || minute >= routine.shopEndMin) return false;
  if (ctx.motion.lastShopDay === ctx.day) return false;
  const chance = ctx.preferences.trait === "diligent" ? 0.9 : SHOP_CHANCE_PER_DAY;
  return hashRoll(ctx, 601) < chance;
}

/** Evaluate the resident behavior tree for this tick. */
export function runResidentBehavior(ctx: ResidentBrainContext): BtStatus {
  return tickBehaviorTree(RESIDENT_BEHAVIOR_TREE, ctx);
}

// ---------------------------------------------------------------------------
// AI directive interpreter
// ---------------------------------------------------------------------------

function findResidentByNameOrId(
  world: World,
  target: string,
): { eid: EntityId; info: ResidentInfoComponent } | null {
  const needle = target.trim().toLowerCase();
  if (needle.length === 0) return null;
  for (const eid of world.query(ResidentInfo)) {
    const info = world.getComponent(eid, ResidentInfo);
    if (!info) continue;
    if (info.id.toLowerCase() === needle || info.name.toLowerCase() === needle) {
      return { eid, info };
    }
  }
  return null;
}

function travelToEntity(
  ctx: ResidentBrainContext,
  targetEid: EntityId,
  goal: GoalCode,
  onArriveActivity: ActivityCode,
): TravelStatus {
  const transform = ctx.world.getTransform(targetEid);
  if (!transform) return "unreachable";
  const self = ctx.world.getTransform(ctx.eid);
  if (!self) return "unreachable";
  const dist = Math.hypot(transform.x - self.x, transform.y - self.y);
  if (dist <= 2) {
    clearDestination(ctx.motion);
    setState(ctx, {
      activity: onArriveActivity,
      goal,
      placeId: null,
      indoor: false,
      brain: "ai",
    });
    return "arrived";
  }
  const targetTile = tileOfPosition(ctx.sim.map, transform.x, transform.y);
  const from = currentTile(ctx);
  const ok = setPathDestination(ctx.sim, ctx.motion, from, targetTile, `entity:${targetEid}`);
  if (!ok) return "unreachable";
  // The entity may have moved: recompute arrival by distance again next tick.
  if (dist <= 0.6) {
    setState(ctx, {
      activity: onArriveActivity,
      goal,
      placeId: null,
      indoor: false,
      brain: "ai",
    });
    return "arrived";
  }
  setState(ctx, {
    activity: "commuting",
    goal,
    placeId: null,
    indoor: false,
    brain: "ai",
  });
  return "moving";
}

/**
 * Interpret the active `ResidentDirective` for this tick. Mirrors BT actions
 * but always tags state with brain = "ai".
 */
export function runAiDirective(ctx: ResidentBrainContext): void {
  const directive = ctx.directive;
  if (directive === null) return;
  const target = directive.target;
  const brain = "ai" as const;
  const actionName: AiAction = directive.action;

  switch (actionName) {
    case "wait": {
      clearDestination(ctx.motion);
      setState(ctx, {
        activity: "leisure",
        goal: "ai",
        placeId: ctx.state.placeId,
        indoor: ctx.state.indoor,
        brain,
      });
      return;
    }
    case "go_to": {
      const placeId = target !== null && getSimPlace(ctx.sim, target) ? target : "plaza";
      const { status } = travelToPlace(ctx, placeId, "ai", "leisure", brain);
      if (status === "unreachable") {
        setState(ctx, { activity: "leisure", goal: "ai", placeId, indoor: false, brain });
      }
      return;
    }
    case "eat": {
      const desired = target !== null && getSimPlace(ctx.sim, target) ? target : nearestFoodPlace(ctx);
      const placeId = mealPlaceWithCapacity(ctx, desired);
      const { status, place } = travelToPlace(ctx, placeId, "ai", "eating", brain);
      if (status === "unreachable" || place === null) {
        setState(ctx, { activity: "eating", goal: "ai", placeId, indoor: false, brain });
        return;
      }
      if (status === "moving") return;
      const key = `${directive.issuedTick}:eat`;
      if (ctx.motion.aiAppliedKey !== key) {
        ctx.motion.aiAppliedKey = key;
        const mealEconomy = consumeMeal(ctx.world, ctx.sim, ctx.eid, ctx.info, placeId);
        ctx.needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
          hunger: ctx.needs.hunger + 45,
        });
        if (mealEconomy.paid > 0) {
          ctx.emotions = nudgeEmotions(ctx.world, ctx.eid, ctx.emotions, { joy: 2 });
        }
        startBusy(ctx, "eating", EAT_DURATION_TICKS);
        incrementMeals(ctx);
        recordMealEvent(ctx, "eat", place.name);
      }
      return;
    }
    case "drink": {
      const placeId =
        target !== null && getSimPlace(ctx.sim, target)
          ? target
          : (nearestPlace(ctx, ["home", "well", "tavern"])?.id ?? "home");
      const { status, place } = travelToPlace(ctx, placeId, "ai", "drinking", brain);
      if (status === "unreachable" || place === null) return;
      if (status === "moving") return;
      const key = `${directive.issuedTick}:drink`;
      if (ctx.motion.aiAppliedKey !== key) {
        ctx.motion.aiAppliedKey = key;
        ctx.needs = patchResidentNeeds(ctx.world, ctx.eid, ctx.needs, {
          thirst: ctx.needs.thirst + DRINK_RESTORE,
        });
        startBusy(ctx, "drinking", DRINK_DURATION_TICKS);
      }
      return;
    }
    case "sleep": {
      const placeId =
        target !== null && getSimPlace(ctx.sim, target) ? target : ctx.info.homeId;
      travelToPlace(ctx, placeId, "ai", "sleeping", brain);
      return;
    }
    case "work": {
      const placeId =
        target !== null && getSimPlace(ctx.sim, target)
          ? target
          : (ctx.info.workplaceId ?? "plaza");
      travelToPlace(ctx, placeId, "ai", "working", brain);
      return;
    }
    case "socialize": {
      if (target !== null) {
        const other = findResidentByNameOrId(ctx.world, target);
        if (other !== null && other.eid !== ctx.eid) {
          const status = travelToEntity(ctx, other.eid, "ai", "socializing");
          if (status !== "unreachable") return;
        }
        if (getSimPlace(ctx.sim, target)) {
          const { status } = travelToPlace(ctx, target, "ai", "socializing", brain);
          if (status !== "unreachable") return;
        }
      }
      const placeId = chooseSocialPlace(ctx);
      travelToPlace(ctx, placeId, "ai", "socializing", brain);
      return;
    }
    case "wander": {
      const block = Math.floor(ctx.minute / 60);
      const candidates = ["plaza", "pond", "orchard", "library", "home"] as const;
      const idx = hash32(ctx.sim.seed, residentHash(ctx), ctx.day, block, 811) % candidates.length;
      let placeId: string = candidates[idx]!;
      if (target !== null && getSimPlace(ctx.sim, target)) placeId = target;
      travelToPlace(ctx, placeId, "ai", "leisure", brain);
      return;
    }
    case "shelter": {
      const placeId =
        target !== null && getSimPlace(ctx.sim, target) ? target : chooseShelterPlace(ctx);
      travelToPlace(ctx, placeId, "ai", "sheltering", brain);
      return;
    }
  }
}

/** Advance a resident along its current path for one tick. */
export type TravelGait = "walk" | "run";

/**
 * Decide whether a commuting resident walks or runs:
 * - `run` for shelter trips, urgent needs (hunger/thirst/energy/hygiene/social)
 *   and when already late for a committed work/school/lunch shift;
 * - `walk` for ordinary commuting/errands and whenever not commuting.
 */
export function residentTravelGait(ctx: ResidentBrainContext): TravelGait {
  const state = ctx.state;
  if (state.activity !== "commuting") return "walk";
  if (state.goal === "shelter") return "run";
  const needs = ctx.needs;
  if (
    needs.hunger <= URGENT_HUNGER ||
    needs.thirst <= URGENT_THIRST ||
    needs.energy <= URGENT_ENERGY ||
    needs.hygiene <= URGENT_HYGIENE ||
    needs.social <= URGENT_SOCIAL
  ) {
    return "run";
  }
  if (state.goal === "work" && ctx.routine.shift !== null && ctx.minute >= ctx.routine.shift.startMin) {
    return "run";
  }
  if (state.goal === "school" && ctx.routine.school !== null && ctx.minute >= ctx.routine.school.startMin) {
    return "run";
  }
  if (state.goal === "lunch" && ctx.routine.lunchStartMin !== null && ctx.minute >= ctx.routine.lunchStartMin) {
    return "run";
  }
  return "walk";
}

export function advanceResident(
  ctx: ResidentBrainContext,
  step: number,
): boolean {
  return advanceAlongPath(ctx.world, ctx.eid, ctx.motion, step, ctx.sim.map);
}
