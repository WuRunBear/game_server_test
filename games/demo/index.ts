/**
 * Reference demo game module for the persistent world kernel.
 *
 * Players spawn in a bounded arena, move with the `move` command, and collect
 * orbs for score. All gameplay lives here as plain code; the kernel only knows
 * about entities, components, systems, commands and lifecycle hooks.
 */
import { defineComponent } from "../../src/core/component.js";
import type { EntityId } from "../../src/core/types.js";
import type { World } from "../../src/core/world.js";
import { defineGame } from "../../src/game/definition.js";
import type {
  CommandHandler,
  GameContext,
  SessionInfo,
  System,
} from "../../src/game/definition.js";

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export interface PlayerComponent {
  color: string;
}

export interface ScoreComponent {
  value: number;
}

export interface OrbComponent {
  value: number;
}

export interface IntentComponent {
  dx: number;
  dy: number;
}

export const Player = defineComponent<PlayerComponent>("Player", {
  replicated: true,
});
export const Score = defineComponent<ScoreComponent>("Score", {
  replicated: true,
});
export const Orb = defineComponent<OrbComponent>("Orb", {
  replicated: true,
});
export const Intent = defineComponent<IntentComponent>("Intent", {
  replicated: false,
  persist: false,
});

// ---------------------------------------------------------------------------
// Tunables (exported so tests and tools can reference the same numbers)
// ---------------------------------------------------------------------------

export const MOVE_SPEED = 6;
export const MIN_COORD = -64;
export const MAX_COORD = 64;
export const COLLECT_RADIUS = 1.0;
export const DEFAULT_SPACE = "default";
export const PLAYER_COLOR = "#4ade80";
export const SPAWN_COLUMNS = 4;
export const SPAWN_OFFSET_X = -3;
export const SPAWN_SPACING_X = 2;
export const SPAWN_SPACING_Y = 2;

/** Initial orb layout: [x, y, value] in the default space. */
export const ORB_SPAWNS: ReadonlyArray<readonly [number, number, number]> = [
  [3, 0, 1],
  [-4, 2, 2],
  [10, -6, 3],
  [25, 0, 4],
  [-30, 30, 5],
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function spawnOrb(world: World, x: number, y: number, value: number): EntityId {
  return world.createEntity("orb", {
    transform: { x, y, space: DEFAULT_SPACE },
    components: [[Orb, { value }]],
  });
}

function spawnPlayer(world: World, x: number, y: number): EntityId {
  return world.createEntity("player", {
    transform: { x, y, space: DEFAULT_SPACE },
    components: [
      [Player, { color: PLAYER_COLOR }],
      [Score, { value: 0 }],
      [Intent, { dx: 0, dy: 0 }],
    ],
  });
}

// ---------------------------------------------------------------------------
// Systems
// ---------------------------------------------------------------------------

/** Move every entity that has both Intent and Transform, clamped to the arena. */
export const movementSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  const distance = MOVE_SPEED * (ctx.dtMs / 1000);
  for (const eid of world.query(Intent)) {
    const intent = world.getComponent(eid, Intent);
    const transform = world.getTransform(eid);
    if (!intent || !transform) continue;
    const x = clamp(transform.x + intent.dx * distance, MIN_COORD, MAX_COORD);
    const y = clamp(transform.y + intent.dy * distance, MIN_COORD, MAX_COORD);
    world.updateTransform(eid, { x, y });
  }
};

/**
 * Each player collects every Orb within COLLECT_RADIUS in its own space, in
 * ascending orb entity id order. Orbs are destroyed and a `collected` event is
 * emitted for each one with the player's new total score.
 */
export const collectSystem: System = (ctx: GameContext): void => {
  const { world } = ctx;
  const destroyed = new Set<EntityId>();

  for (const playerEid of world.query(Player)) {
    const playerTransform = world.getTransform(playerEid);
    if (!playerTransform) continue;

    // queryRadius returns ids in ascending order and uses an inclusive radius.
    const nearby = world.queryRadius(
      playerTransform.space,
      playerTransform.x,
      playerTransform.y,
      COLLECT_RADIUS,
    );
    let score = world.getComponent(playerEid, Score);

    for (const orbEid of nearby) {
      if (orbEid === playerEid || destroyed.has(orbEid)) continue;
      if (!world.hasComponent(orbEid, Orb)) continue;
      const orb = world.getComponent(orbEid, Orb);
      const orbTransform = world.getTransform(orbEid);
      if (!orb || !orbTransform || orbTransform.space !== playerTransform.space) {
        continue;
      }

      destroyed.add(orbEid);
      world.destroyEntity(orbEid);

      const value = (score?.value ?? 0) + orb.value;
      score = { value };
      world.setComponent(playerEid, Score, score);
      ctx.emitAll("collected", { entityId: playerEid, value });
    }
  }
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** `move` command: `{ dx, dy }` finite numbers, clamped to unit length. */
export const moveCommand: CommandHandler = (
  ctx: GameContext,
  session: SessionInfo,
  payload: unknown,
): void => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return;
  }
  const { dx, dy } = payload as Record<string, unknown>;
  if (typeof dx !== "number" || typeof dy !== "number") return;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;

  let nx = dx;
  let ny = dy;
  const length = Math.hypot(dx, dy);
  if (length > 1) {
    nx = dx / length;
    ny = dy / length;
  }

  const eid = session.entityId;
  if (eid === null) return;
  if (!ctx.world.hasEntity(eid)) return;
  ctx.world.setComponent(eid, Intent, { dx: nx, dy: ny });
};

// ---------------------------------------------------------------------------
// Game definition
// ---------------------------------------------------------------------------

export const demoGame = defineGame({
  id: "demo",

  components: [Player, Score, Orb, Intent],

  systems: [movementSystem, collectSystem],

  commands: {
    move: moveCommand,
  },

  onCreate(world: World): void {
    for (const [x, y, value] of ORB_SPAWNS) {
      spawnOrb(world, x, y, value);
    }
  },

  onJoin(ctx: GameContext, session: SessionInfo): void {
    // Read-only observers never spawn a player avatar.
    if (session.observer === true) return;
    // Controller-only sessions do not own a player avatar.
    if (
      session.controller === true &&
      !(session.roles ?? []).some((role) => role === "player" || role === "admin")
    ) {
      return;
    }
    // Resumed sessions already have their persisted entity bound.
    if (session.entityId !== null) return;
    const { world } = ctx;
    const count = world.query(Player).length;
    const x = SPAWN_OFFSET_X + (count % SPAWN_COLUMNS) * SPAWN_SPACING_X;
    const y = Math.floor(count / SPAWN_COLUMNS) * SPAWN_SPACING_Y;
    const eid = spawnPlayer(world, x, y);
    ctx.bindEntity(session.sessionId, eid);
  },

  onLeave(): void {
    // Keep the player's entity in the world; it is rebound when the same
    // participantKey joins again.
  },
});
