/**
 * Game-agnostic sector activity grid for simulation LOD / dormant regions.
 *
 * The grid partitions a bounded 2D world into square sectors of configurable
 * size. Focus points (for example living players or active observers) with an
 * active radius mark every sector their circle intersects as active for the
 * current tick. With a non-zero `lingerTicks` hysteresis window sectors stay
 * active for a configurable number of ticks after the last focus left them so
 * entities near sector borders do not thrash between awake and dormant.
 *
 * The kernel has no gameplay concepts here: game systems decide which focus
 * points to feed in and which entities/systems consult `isActive` /
 * `isSectorActive`. Activity state is deliberately transient (never persisted);
 * games derive it each tick from current focus positions.
 */

export interface ActivityGridBounds {
  /** Bounded world width in world units starting at `originX`. */
  width: number;
  /** Bounded world height in world units starting at `originY`. */
  height: number;
  /** World x coordinate of the grid origin (default 0). */
  originX?: number;
  /** World y coordinate of the grid origin (default 0). */
  originY?: number;
}

export interface ActivityFocus {
  x: number;
  y: number;
  /** Optional per-focus active radius; defaults to the grid's activeRadius. */
  radius?: number;
}

export type EmptyFocusBehavior = "dormant" | "all-active";

export interface ActivityGridOptions {
  /** Sector edge length in world units (finite > 0). */
  sectorSize: number;
  /** Default active radius around focus points (finite >= 0; default 0). */
  activeRadius?: number;
  /** Extra ticks a sector stays active after the last mark (integer >= 0; default 0). */
  lingerTicks?: number;
  /** Optional bounded grid over a finite world; omitted = unbounded sectors. */
  bounds?: ActivityGridBounds;
  /**
   * Behavior when `update()` is called with an empty focus list:
   * `"dormant"` (default) lets sectors expire with hysteresis, while
   * `"all-active"` marks every bounded sector active (requires bounds).
   */
  onEmptyFocus?: EmptyFocusBehavior;
}

export interface ActivitySector {
  sx: number;
  sy: number;
}

export interface ActivityGridStats {
  /** Tick of the most recent update. */
  tick: number;
  /** Number of update() calls. */
  updates: number;
  /** Active sectors after the most recent update. */
  activeSectorCount: number;
  /** Number of focus points supplied to the most recent update. */
  lastFocusCount: number;
  /** Unique sectors marked by the most recent update (including lingering refresh). */
  markedSectorsLastUpdate: number;
  /** Sum of active-sector counts over all updates. */
  totalActiveSectorTicks: number;
}

export interface ActivityGridSnapshot extends ActivityGridStats {
  sectorSize: number;
  activeRadius: number;
  lingerTicks: number;
  onEmptyFocus: EmptyFocusBehavior;
  bounds: {
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null;
  sectorColumns: number | null;
  sectorRows: number | null;
  /** Active sectors sorted by sy then sx (deterministic order). */
  activeSectors: ActivitySector[];
}

interface ResolvedBounds {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
}

type SectorKey = number | string;

function assertFiniteNumber(label: string, value: unknown, opts: { min?: number; exclusiveMin?: boolean } = {}): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number, got ${String(value)}`);
  }
  if (opts.min !== undefined) {
    if (opts.exclusiveMin === true ? !(value > opts.min) : !(value >= opts.min)) {
      throw new Error(
        `${label} must be ${opts.exclusiveMin === true ? ">" : ">="} ${opts.min}, got ${value}`,
      );
    }
  }
  return value;
}

function assertInteger(label: string, value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${label} must be an integer >= ${min}, got ${String(value)}`);
  }
  return value;
}

function circleIntersectsSector(
  cx: number,
  cy: number,
  radius: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  const nx = cx < x0 ? x0 : cx > x1 ? x1 : cx;
  const ny = cy < y0 ? y0 : cy > y1 ? y1 : cy;
  const dx = cx - nx;
  const dy = cy - ny;
  return dx * dx + dy * dy <= radius * radius;
}

export class ActivityGrid {
  readonly sectorSize: number;
  readonly activeRadius: number;
  readonly lingerTicks: number;
  readonly onEmptyFocus: EmptyFocusBehavior;
  private readonly bounds: ResolvedBounds | null;
  /** sector key -> expiry tick (inclusive); bounded keys are numeric. */
  private readonly active = new Map<SectorKey, number>();
  private tickValue = 0;
  private updateCount = 0;
  private lastFocusCount = 0;
  private markedSectorsLastUpdate = 0;
  private totalActiveSectorTicks = 0;

  constructor(options: ActivityGridOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("ActivityGrid: options object is required");
    }
    this.sectorSize = assertFiniteNumber("ActivityGrid.sectorSize", options.sectorSize, {
      min: 0,
      exclusiveMin: true,
    });
    this.activeRadius =
      options.activeRadius === undefined
        ? 0
        : assertFiniteNumber("ActivityGrid.activeRadius", options.activeRadius, { min: 0 });
    this.lingerTicks =
      options.lingerTicks === undefined
        ? 0
        : assertInteger("ActivityGrid.lingerTicks", options.lingerTicks, 0);
    const emptyBehavior = options.onEmptyFocus ?? "dormant";
    if (emptyBehavior !== "dormant" && emptyBehavior !== "all-active") {
      throw new Error(
        `ActivityGrid.onEmptyFocus must be "dormant" or "all-active", got ${String(emptyBehavior)}`,
      );
    }
    this.onEmptyFocus = emptyBehavior;

    if (options.bounds !== undefined) {
      const raw = options.bounds;
      if (raw === null || typeof raw !== "object") {
        throw new Error("ActivityGrid.bounds must be an object when provided");
      }
      const width = assertFiniteNumber("ActivityGrid.bounds.width", raw.width, {
        min: 0,
        exclusiveMin: true,
      });
      const height = assertFiniteNumber("ActivityGrid.bounds.height", raw.height, {
        min: 0,
        exclusiveMin: true,
      });
      const originX =
        raw.originX === undefined
          ? 0
          : assertFiniteNumber("ActivityGrid.bounds.originX", raw.originX);
      const originY =
        raw.originY === undefined
          ? 0
          : assertFiniteNumber("ActivityGrid.bounds.originY", raw.originY);
      this.bounds = {
        originX,
        originY,
        width,
        height,
        cols: Math.ceil(width / this.sectorSize),
        rows: Math.ceil(height / this.sectorSize),
      };
    } else {
      this.bounds = null;
    }
    if (this.onEmptyFocus === "all-active" && this.bounds === null) {
      throw new Error('ActivityGrid: onEmptyFocus "all-active" requires bounds');
    }
  }

  /** Bounded grid dimensions, or null for an unbounded grid. */
  get sectorColumns(): number | null {
    return this.bounds?.cols ?? null;
  }

  get sectorRows(): number | null {
    return this.bounds?.rows ?? null;
  }

  /** Tick of the last update. */
  get tick(): number {
    return this.tickValue;
  }

  /** Number of active sectors after the most recent update. */
  get activeSectorCount(): number {
    return this.active.size;
  }

  /**
   * Apply one tick of focus points. Expired sectors are pruned first; sectors
   * intersecting any focus circle are marked active through `tick + lingerTicks`
   * (inclusive). Updates are deterministic and bounded by O(active sectors +
   * sectors covered by foci).
   */
  update(tick: number, foci: readonly ActivityFocus[]): ActivityGridStats {
    const validatedTick = assertInteger("ActivityGrid.update tick", tick, 0);
    if (!Array.isArray(foci)) {
      throw new Error("ActivityGrid.update foci must be an array");
    }
    this.tickValue = validatedTick;
    this.updateCount += 1;
    this.lastFocusCount = foci.length;

    for (const [key, expiresAt] of this.active) {
      if (expiresAt < validatedTick) this.active.delete(key);
    }

    const nextExpiry = validatedTick + this.lingerTicks;
    const marked = new Set<SectorKey>();

    if (foci.length === 0) {
      if (this.onEmptyFocus === "all-active" && this.bounds !== null) {
        for (let sy = 0; sy < this.bounds.rows; sy += 1) {
          for (let sx = 0; sx < this.bounds.cols; sx += 1) {
            const key = this.keyOf(sx, sy);
            this.markKey(key, nextExpiry);
            marked.add(key);
          }
        }
      }
    } else {
      for (const focus of foci) {
        if (focus === null || typeof focus !== "object") {
          throw new Error("ActivityGrid.update focus must be an object");
        }
        const x = assertFiniteNumber("ActivityGrid.update focus.x", focus.x);
        const y = assertFiniteNumber("ActivityGrid.update focus.y", focus.y);
        const radius =
          focus.radius === undefined
            ? this.activeRadius
            : assertFiniteNumber("ActivityGrid.update focus.radius", focus.radius, { min: 0 });
        this.markCircle(x, y, radius, nextExpiry, marked);
      }
    }

    this.markedSectorsLastUpdate = marked.size;
    this.totalActiveSectorTicks += this.active.size;
    return this.getStats();
  }

  /** Whether the sector containing world point (x, y) is active. */
  isActive(x: number, y: number): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (this.bounds !== null) {
      const { originX, originY, width, height } = this.bounds;
      if (x < originX || y < originY || x >= originX + width || y >= originY + height) {
        return false;
      }
    }
    const originX = this.bounds?.originX ?? 0;
    const originY = this.bounds?.originY ?? 0;
    const sx = Math.floor((x - originX) / this.sectorSize);
    const sy = Math.floor((y - originY) / this.sectorSize);
    return this.isSectorActive(sx, sy);
  }

  /** Whether sector (sx, sy) is currently active. Out-of-bounds sectors are inactive. */
  isSectorActive(sx: number, sy: number): boolean {
    if (!Number.isInteger(sx) || !Number.isInteger(sy)) return false;
    if (this.bounds !== null) {
      if (sx < 0 || sy < 0 || sx >= this.bounds.cols || sy >= this.bounds.rows) return false;
    }
    const expiresAt = this.active.get(this.keyOf(sx, sy));
    return expiresAt !== undefined && expiresAt >= this.tickValue;
  }

  /** Active sectors sorted by sy then sx. Returns a fresh array. */
  get activeSectors(): ActivitySector[] {
    const keys = [...this.active.keys()];
    if (this.bounds !== null) {
      keys.sort((a, b) => (a as number) - (b as number));
    } else {
      keys.sort((a, b) => {
        const [ax, ay] = parseUnboundedKey(a as string);
        const [bx, by] = parseUnboundedKey(b as string);
        return ay - by || ax - bx;
      });
    }
    return keys.map((key) => this.sectorOfKey(key));
  }

  /** Iterate active sectors in deterministic (sy, sx) order. */
  forEachActiveSector(callback: (sx: number, sy: number) => void): void {
    for (const sector of this.activeSectors) callback(sector.sx, sector.sy);
  }

  /** Bounded diagnostic counters (no active sector list). */
  getStats(): ActivityGridStats {
    return {
      tick: this.tickValue,
      updates: this.updateCount,
      activeSectorCount: this.active.size,
      lastFocusCount: this.lastFocusCount,
      markedSectorsLastUpdate: this.markedSectorsLastUpdate,
      totalActiveSectorTicks: this.totalActiveSectorTicks,
    };
  }

  /** Full deterministic diagnostic snapshot including active sectors. */
  snapshot(): ActivityGridSnapshot {
    return {
      ...this.getStats(),
      sectorSize: this.sectorSize,
      activeRadius: this.activeRadius,
      lingerTicks: this.lingerTicks,
      onEmptyFocus: this.onEmptyFocus,
      bounds:
        this.bounds === null
          ? null
          : {
              originX: this.bounds.originX,
              originY: this.bounds.originY,
              width: this.bounds.width,
              height: this.bounds.height,
            },
      sectorColumns: this.bounds?.cols ?? null,
      sectorRows: this.bounds?.rows ?? null,
      activeSectors: this.activeSectors,
    };
  }

  /** Clear all activity and counters (diagnostics/tests). */
  reset(): void {
    this.active.clear();
    this.tickValue = 0;
    this.updateCount = 0;
    this.lastFocusCount = 0;
    this.markedSectorsLastUpdate = 0;
    this.totalActiveSectorTicks = 0;
  }

  private keyOf(sx: number, sy: number): SectorKey {
    if (this.bounds !== null) return sy * this.bounds.cols + sx;
    return `${sx},${sy}`;
  }

  private sectorOfKey(key: SectorKey): ActivitySector {
    if (this.bounds !== null) {
      const numeric = key as number;
      const sy = Math.floor(numeric / this.bounds.cols);
      return { sx: numeric - sy * this.bounds.cols, sy };
    }
    const [sx, sy] = parseUnboundedKey(key as string);
    return { sx, sy };
  }

  private markKey(key: SectorKey, expiresAt: number): void {
    const previous = this.active.get(key);
    if (previous === undefined || expiresAt > previous) {
      this.active.set(key, expiresAt);
    }
  }

  private markCircle(
    x: number,
    y: number,
    radius: number,
    expiresAt: number,
    marked: Set<SectorKey>,
  ): void {
    const originX = this.bounds?.originX ?? 0;
    const originY = this.bounds?.originY ?? 0;
    const size = this.sectorSize;
    let minSx = Math.floor((x - radius - originX) / size);
    let maxSx = Math.floor((x + radius - originX) / size);
    let minSy = Math.floor((y - radius - originY) / size);
    let maxSy = Math.floor((y + radius - originY) / size);
    if (radius === 0) {
      // A point focus touches only its containing (half-open) sector.
      minSx = Math.floor((x - originX) / size);
      maxSx = minSx;
      minSy = Math.floor((y - originY) / size);
      maxSy = minSy;
    }
    if (this.bounds !== null) {
      if (maxSx < 0 || maxSy < 0 || minSx >= this.bounds.cols || minSy >= this.bounds.rows) {
        return;
      }
      if (minSx < 0) minSx = 0;
      if (minSy < 0) minSy = 0;
      if (maxSx >= this.bounds.cols) maxSx = this.bounds.cols - 1;
      if (maxSy >= this.bounds.rows) maxSy = this.bounds.rows - 1;
    }
    const radiusSq = radius * radius;
    for (let sy = minSy; sy <= maxSy; sy += 1) {
      const y0 = originY + sy * size;
      const y1 = y0 + size;
      for (let sx = minSx; sx <= maxSx; sx += 1) {
        if (radius === 0) {
          // Point is guaranteed inside this sector (bounded or unbounded).
          const key = this.keyOf(sx, sy);
          this.markKey(key, expiresAt);
          marked.add(key);
          continue;
        }
        const x0 = originX + sx * size;
        const x1 = x0 + size;
        // Circle-vs-AABB distance check keeps corner sectors inactive; use
        // squared distance to avoid trig/sqrt and keep behavior deterministic.
        const nx = x < x0 ? x0 : x > x1 ? x1 : x;
        const ny = y < y0 ? y0 : y > y1 ? y1 : y;
        const dx = x - nx;
        const dy = y - ny;
        if (dx * dx + dy * dy <= radiusSq) {
          const key = this.keyOf(sx, sy);
          this.markKey(key, expiresAt);
          marked.add(key);
        }
      }
    }
  }
}

function parseUnboundedKey(key: string): [number, number] {
  const comma = key.indexOf(",");
  return [Number(key.slice(0, comma)), Number(key.slice(comma + 1))];
}

/** Convenience helper used by games: whether any focus circle covers point (x, y). */
export function isPointActive(
  grid: ActivityGrid,
  x: number,
  y: number,
): boolean {
  return grid.isActive(x, y);
}

/**
 * Pure helper: circle-vs-sector intersection used by ActivityGrid (exported
 * for games/tests that need the same sector-coverage semantics without a grid).
 */
export function circleIntersectsSectorBounds(
  cx: number,
  cy: number,
  radius: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  return circleIntersectsSector(cx, cy, radius, x0, y0, x1, y1);
}
