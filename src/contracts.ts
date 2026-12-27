export const TICK_MS = 50;
export const SPEED = 100;
export const WORLD_SIZE = 800;

export interface Move {
  seq: number;
  x: number;
  y: number;
}

export interface PlayerView {
  id: string;
  x: number;
  y: number;
}

export interface Snapshot {
  worldId: string;
  tick: number;
  players: PlayerView[];
}

export interface SavedPlayer extends PlayerView {
  tokenHash: string;
}

export interface WorldSave {
  version: 1;
  worldId: string;
  tick: number;
  players: SavedPlayer[];
}

export interface Store {
  load(): Promise<WorldSave | null>;
  save(record: WorldSave): Promise<void>;
}

/** Transport sees the public world view and session actions only. */
export interface Gateway {
  connect(token?: string): { playerId: string; token: string };
  disconnect(playerId: string): void;
  move(playerId: string, input: Move): boolean;
  snapshot(): Snapshot;
}
