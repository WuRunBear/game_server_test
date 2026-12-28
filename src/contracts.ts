export const TICK_MS = 50;
export const SPEED = 100;
export const WORLD_SIZE = 800;

export function checkedWorldSize(size = WORLD_SIZE): number {
  if (!Number.isSafeInteger(size) || size < 1 || size > 16_384) throw new RangeError("Invalid world size");
  return size;
}

export interface Move {
  seq: number;
  x: number;
  y: number;
  /** x/y denote a destination for this step, rather than a direction. */
  toward?: true;
}

export interface Action {
  seq: number;
  name: string;
  target?: string;
  item?: string;
}

export interface Point {
  x: number;
  y: number;
}

export function inWorld({ x, y }: Point, size: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= size && y <= size;
}

export interface Located extends Point {
  id: string;
}

export interface Navigation {
  /** Stop a single movement segment at first contact. */
  clip(from: Point, to: Point): Point;
  /** Ordered waypoints including the reachable destination, or [] when unreachable. */
  route(from: Point, goal: Point): readonly Point[];
}

export type PlayerView = Located;

export interface EntityView extends Located {
  kind: string;
}

export interface SavedPlayer extends PlayerView {
  tokenHash: string;
}

export interface GameData {
  id: string;
  state: object;
}

export interface Snapshot {
  worldId: string;
  tick: number;
  players: PlayerView[];
  onlineCount?: number;
  entities?: EntityView[];
  game?: GameData;
}

export type WorldSave = {
  worldId: string;
  tick: number;
  players: SavedPlayer[];
} & ({ version: 1; game?: never; size?: never } |
  { version: 2; game: GameData; savedAtMs?: number; size?: number });

export interface Store {
  /** Reserve a single writer for the entire read/run/final-save cycle. */
  acquire?(): Promise<() => Promise<void>>;
  load(): Promise<WorldSave | null>;
  save(record: WorldSave): Promise<void>;
}

/** One instance per world. Games receive public positions only, never session credentials. */
export interface Scenario {
  id: string;
  /** Width and height of the square world. Omitted for the original 800-unit map. */
  readonly size?: number;
  create(context: { worldId?: string; tick: number; playerIds: readonly string[]; saved?: object }): Game;
}

export interface Game {
  /** Opt into spatial filtering of players and game-owned entities. */
  readonly viewRadius?: number;
  nearby?(observer: PlayerView, radius: number): EntityView[];
  createPlayer(playerId: string): void;
  /** Fraction of the world's movement budget allowed at the start of this step. */
  movementScale?(tick: number, player: PlayerView): number;
  /** Return the same immutable map until a change invalidates planned routes. */
  navigation?(): Navigation;
  step(tick: number, online: readonly PlayerView[]): void;
  /** Equivalent to empty steps in (from, to]. Omit to pause during downtime. */
  advanceEmpty?(from: number, to: number): void;
  act(tick: number, player: PlayerView, action: Action): string;
  view(): object;
  personal(playerId: string, position?: PlayerView): object;
  save(): object;
}

/** Transport sees the public world view and session actions only. */
export interface Gateway {
  connect(token?: string): { playerId: string; token: string };
  disconnect(playerId: string): void;
  move(playerId: string, input: Move): boolean;
  act(playerId: string, action: Action): { tick: number; code: string };
  personal(playerId: string): object | undefined;
  snapshot(): Snapshot;
  project?(playerId: string, shared: Snapshot): Snapshot;
}
