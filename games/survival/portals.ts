/**
 * Portal tuning constants shared by map planning, systems and tests.
 * Kept in a separate module so map.ts and content.ts stay cycle-free.
 */

/** Trigger distance from a player's center to a portal entity transform. */
export const PORTAL_RADIUS = 1.0;
/** Ticks a player must wait before another portal can trigger. */
export const PORTAL_COOLDOWN_TICKS = 20;
/** Minimum landing distance from the destination portal entity transform. */
export const PORTAL_SAFE_DISTANCE = 1.5;
