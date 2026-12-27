import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  SPEED,
  TICK_MS,
  WORLD_SIZE,
  type Move,
  type SavedPlayer,
  type Snapshot,
  type WorldSave,
} from "./contracts.js";

type Session = {
  player: SavedPlayer;
  lastSeq: number;
  dx: number;
  dy: number;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function clamp(value: number): number {
  return Math.max(0, Math.min(WORLD_SIZE, value));
}

export class World {
  private readonly worldId: string;
  private tick = 0;
  private readonly playersByHash = new Map<string, SavedPlayer>();
  private readonly online = new Map<string, Session>();

  constructor(worldId: string, saved?: WorldSave) {
    if (!worldId.trim()) throw new Error("Invalid world ID");
    this.worldId = worldId;
    if (saved === undefined) return;
    if (saved.version !== 1 || saved.worldId !== worldId) {
      throw new Error("Incompatible world save");
    }
    this.tick = saved.tick;
    for (const { id, tokenHash, x, y } of saved.players) {
      this.playersByHash.set(tokenHash, { id, tokenHash, x, y });
    }
  }

  connect(token?: string): { playerId: string; token: string } {
    let player: SavedPlayer;
    if (token === undefined) {
      token = randomBytes(32).toString("hex");
      const tokenHash = hashToken(token);
      player = { id: randomUUID(), tokenHash, x: WORLD_SIZE / 2, y: WORLD_SIZE / 2 };
      this.playersByHash.set(tokenHash, player);
    } else {
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
        throw new Error("Invalid player token");
      }
      const saved = this.playersByHash.get(hashToken(token));
      if (!saved) throw new Error("Invalid player token");
      if (this.online.has(saved.id)) throw new Error("Player already online");
      player = saved;
    }
    this.online.set(player.id, { player, lastSeq: 0, dx: 0, dy: 0 });
    return { playerId: player.id, token };
  }

  disconnect(playerId: string): void {
    this.online.delete(playerId);
  }

  move(playerId: string, input: Move): boolean {
    const session = this.online.get(playerId);
    if (!session || !input) return false;
    const { seq, x, y } = input;
    if (
      !Number.isSafeInteger(seq) || seq <= session.lastSeq ||
      !Number.isFinite(x) || Math.abs(x) > 1 ||
      !Number.isFinite(y) || Math.abs(y) > 1
    ) return false;

    const scale = (SPEED * TICK_MS) / 1000 / Math.max(1, Math.hypot(x, y));
    session.lastSeq = seq;
    session.dx = x * scale;
    session.dy = y * scale;
    return true;
  }

  step(): void {
    this.tick++;
    for (const session of this.online.values()) {
      const { player, dx, dy } = session;
      player.x = clamp(player.x + dx);
      player.y = clamp(player.y + dy);
      session.dx = 0;
      session.dy = 0;
    }
  }

  snapshot(): Snapshot {
    return {
      worldId: this.worldId,
      tick: this.tick,
      players: Array.from(this.online.values(), ({ player: { id, x, y } }) => ({ id, x, y })),
    };
  }

  save(): WorldSave {
    return {
      version: 1,
      worldId: this.worldId,
      tick: this.tick,
      players: Array.from(this.playersByHash.values(), (player) => ({ ...player })),
    };
  }
}
