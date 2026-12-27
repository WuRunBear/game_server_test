/** Shared identifier and geometry primitives for the persistent world kernel. */

/** Monotonic runtime entity identifier. Never reused within one world instance. */
export type EntityId = number;

/** Logical simulation step counter. */
export type Tick = number;

/** A 2D transform attached to an entity. Entities without a transform are global (not spatially filtered). */
export interface Transform {
  x: number;
  y: number;
  /** Spatial partition id, e.g. a map id or room id. Defaults to "default". */
  space: string;
}
