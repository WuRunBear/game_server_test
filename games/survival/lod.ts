/**
 * Survival-side integration of the kernel `ActivityGrid` sector LOD.
 *
 * `SURVIVAL_LOD_SECTOR` enables sector-based wildlife dormancy using
 * `SURVIVAL_LOD_RADIUS` (defaults to `SURVIVAL_ACTIVE_RADIUS` when finite,
 * otherwise 64) and `SURVIVAL_LOD_LINGER_TICKS` (default 40) hysteresis ticks.
 * Living players are the focus points; per-space grids are transient runtime
 * state keyed by the `World` instance (WeakMap) and never persisted, so a
 * restored snapshot derives activity from current player positions on the
 * first tick. Offline evolution never calls systems and is unaffected.
 */
import type { World } from "../../src/core/world.js";
import { ActivityGrid, type ActivityFocus } from "../../src/core/lod.js";
import { Dead, Health, PlayerInfo } from "./components.js";
import {
  LOD_LINGER_TICKS,
  LOD_RADIUS,
  LOD_SECTOR_SIZE,
  resolveSpaceMap,
  SPACE_IDS,
} from "./map.js";

/** Whether sector LOD is enabled (SURVIVAL_LOD_SECTOR set to a positive finite number). */
export const SURVIVAL_LOD_ENABLED = Number.isFinite(LOD_SECTOR_SIZE);

interface SpaceLodGrid {
  readonly grid: ActivityGrid;
  readonly width: number;
  readonly height: number;
}

interface SurvivalLodRuntime {
  readonly grids: Map<string, SpaceLodGrid>;
  lastTick: number;
}

const runtimes = new WeakMap<World, SurvivalLodRuntime>();

function runtimeFor(world: World): SurvivalLodRuntime {
  let runtime = runtimes.get(world);
  if (runtime === undefined) {
    runtime = { grids: new Map(), lastTick: -1 };
    runtimes.set(world, runtime);
  }
  return runtime;
}

function gridFor(runtime: SurvivalLodRuntime, space: string): ActivityGrid {
  let entry = runtime.grids.get(space);
  if (entry === undefined) {
    const map = resolveSpaceMap(space);
    const grid = new ActivityGrid({
      sectorSize: LOD_SECTOR_SIZE,
      activeRadius: LOD_RADIUS,
      lingerTicks: LOD_LINGER_TICKS,
      bounds: { width: map.width, height: map.height },
      onEmptyFocus: "dormant",
    });
    entry = { grid, width: map.width, height: map.height };
    runtime.grids.set(space, entry);
  }
  return entry.grid;
}

function livingPlayerFoci(world: World): Map<string, ActivityFocus[]> {
  const bySpace = new Map<string, ActivityFocus[]>();
  for (const eid of world.query(PlayerInfo)) {
    if (world.hasComponent(eid, Dead)) continue;
    const health = world.getComponent(eid, Health);
    if (!health || health.current <= 0) continue;
    const transform = world.getTransform(eid);
    if (!transform) continue;
    let foci = bySpace.get(transform.space);
    if (foci === undefined) {
      foci = [];
      bySpace.set(transform.space, foci);
    }
    foci.push({ x: transform.x, y: transform.y });
  }
  return bySpace;
}

/**
 * Update all per-space activity grids for `tick` from current living player
 * positions. Called once per enemies tick when LOD is enabled; cheap when no
 * entities are in a space (empty focus list -> dormant/linger expiry).
 */
export function updateSurvivalActivity(world: World, tick: number): void {
  if (!SURVIVAL_LOD_ENABLED) return;
  const runtime = runtimeFor(world);
  runtime.lastTick = tick;
  const fociBySpace = livingPlayerFoci(world);
  const spaces = new Set<string>(SPACE_IDS);
  for (const space of fociBySpace.keys()) spaces.add(space);
  for (const space of runtime.grids.keys()) spaces.add(space);
  for (const space of spaces) {
    const grid = gridFor(runtime, space);
    grid.update(tick, fociBySpace.get(space) ?? []);
  }
}

/** Whether a position is in an active sector (dormant when LOD is disabled). */
export function isSurvivalPositionActive(
  world: World,
  space: string,
  x: number,
  y: number,
): boolean {
  if (!SURVIVAL_LOD_ENABLED) return true;
  const runtime = runtimes.get(world);
  if (runtime === undefined) {
    // Derived fresh from current positions if a caller queries before the first
    // enemies tick (e.g. tests or restored hosts). Uses the current world tick.
    updateSurvivalActivity(world, world.tick);
  }
  const activeRuntime = runtimes.get(world)!;
  const entry = activeRuntime.grids.get(space);
  if (entry === undefined) return false;
  return entry.grid.isActive(x, y);
}

export interface SurvivalLodSpaceStats {
  sectorSize: number;
  activeRadius: number;
  lingerTicks: number;
  tick: number;
  updates: number;
  activeSectorCount: number;
  lastFocusCount: number;
  markedSectorsLastUpdate: number;
  totalActiveSectorTicks: number;
  sectorColumns: number | null;
  sectorRows: number | null;
}

export interface SurvivalLodStats {
  enabled: boolean;
  tick: number;
  spaces: Record<string, SurvivalLodSpaceStats>;
}

/** Diagnostic snapshot of per-space activity grids (no active-sector lists). */
export function getSurvivalLodStats(world: World): SurvivalLodStats {
  const runtime = runtimes.get(world);
  const spaces: Record<string, SurvivalLodSpaceStats> = {};
  if (runtime !== undefined) {
    for (const [space, entry] of runtime.grids) {
      const stats = entry.grid.getStats();
      spaces[space] = {
        sectorSize: entry.grid.sectorSize,
        activeRadius: entry.grid.activeRadius,
        lingerTicks: entry.grid.lingerTicks,
        tick: stats.tick,
        updates: stats.updates,
        activeSectorCount: stats.activeSectorCount,
        lastFocusCount: stats.lastFocusCount,
        markedSectorsLastUpdate: stats.markedSectorsLastUpdate,
        totalActiveSectorTicks: stats.totalActiveSectorTicks,
        sectorColumns: entry.grid.sectorColumns,
        sectorRows: entry.grid.sectorRows,
      };
    }
  }
  return {
    enabled: SURVIVAL_LOD_ENABLED,
    tick: runtime?.lastTick ?? world.tick,
    spaces,
  };
}
