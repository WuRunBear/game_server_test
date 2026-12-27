export const TICK_MS = 50;
export const SPEED = 100;
export const WORLD_SIZE = 800;

export interface Move {
  seq: number;
  x: number;
  y: number;
}

export interface Action {
  seq: number;
  name: string;
  target?: string;
}

export interface PlayerView {
  id: string;
  x: number;
  y: number;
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
  game?: GameData;
}

export type WorldSave = {
  worldId: string;
  tick: number;
  players: SavedPlayer[];
} & ({ version: 1; game?: never } | { version: 2; game: GameData; savedAtMs?: number });

export interface Store {
  /** Reserve a single writer for the entire read/run/final-save cycle. */
  acquire?(): Promise<() => Promise<void>>;
  load(): Promise<WorldSave | null>;
  save(record: WorldSave): Promise<void>;
}

/** One instance per world. Games receive public positions only, never session credentials. */
export interface Scenario {
  id: string;
  create(context: { worldId?: string; tick: number; playerIds: readonly string[]; saved?: object }): Game;
}

export interface Game {
  createPlayer(playerId: string): void;
  /** Fraction of the world's movement budget allowed at the start of this step. */
  movementScale?(tick: number, player: PlayerView): number;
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
}
