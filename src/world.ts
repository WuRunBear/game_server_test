import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EntitySpace } from "./space.js";
import {
  SPEED,
  TICK_MS,
  WORLD_SIZE,
  type Action,
  type Game,
  type Gateway,
  type Move,
  type PlayerView,
  type Scenario,
  type SavedPlayer,
  type Snapshot,
  type WorldSave,
} from "./contracts.js";

type Session = {
  player: SavedPlayer;
  lastSeq: number;
  lastAction: number;
  dx: number;
  dy: number;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function clamp(value: number): number {
  return Math.max(0, Math.min(WORLD_SIZE, value));
}

function position({ id, x, y }: PlayerView): PlayerView {
  return { id, x, y };
}

export class World implements Gateway {
  private readonly game?: { id: string; instance: Game };
  private readonly worldId: string;
  private tick = 0;
  private readonly playersByHash = new Map<string, SavedPlayer>();
  private readonly online = new Map<string, Session>();
  private readonly positions = new EntitySpace<PlayerView>();

  constructor(worldId: string, saved?: WorldSave, scenario?: Scenario) {
    if (!worldId.trim()) throw new Error("Invalid world ID");
    this.worldId = worldId;
    if (saved) {
      if (saved.worldId !== worldId ||
          (scenario ? saved.version !== 2 || saved.game.id !== scenario.id : saved.version !== 1)) {
        throw new Error("Incompatible world save or scenario");
      }
      this.tick = saved.tick;
      for (const { id, tokenHash, x, y } of saved.players) {
        this.playersByHash.set(tokenHash, { id, tokenHash, x, y });
      }
    }
    if (scenario) {
      this.game = {
        id: scenario.id,
        instance: scenario.create({
          worldId,
          tick: this.tick,
          playerIds: saved?.players.map(player => player.id) ?? [],
          ...(saved?.game && { saved: saved.game.state }),
        }),
      };
      const radius = this.game.instance.viewRadius;
      if (radius !== undefined && (!Number.isFinite(radius) || radius < 0)) {
        throw new Error("Invalid view radius");
      }
    }
  }

  connect(token?: string): { playerId: string; token: string } {
    let player: SavedPlayer;
    if (token === undefined) {
      token = randomBytes(32).toString("hex");
      const tokenHash = hashToken(token);
      player = { id: randomUUID(), tokenHash, x: WORLD_SIZE / 2, y: WORLD_SIZE / 2 };
      this.game?.instance.createPlayer(player.id);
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
    this.positions.add(position(player));
    this.online.set(player.id, { player, lastSeq: 0, lastAction: 0, dx: 0, dy: 0 });
    return { playerId: player.id, token };
  }

  disconnect(playerId: string): void {
    this.positions.remove(playerId);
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

  act(playerId: string, action: Action) {
    const tick = this.tick;
    const session = this.online.get(playerId);
    if (!session) return { tick, code: "not_joined" };
    if (!this.game) return { tick, code: "no_game" };
    if (!Number.isSafeInteger(action.seq) || action.seq <= session.lastAction) {
      return { tick, code: "stale_action" };
    }
    // An accepted sequence is spent even when the game denies the request.
    session.lastAction = action.seq;
    const code = this.game.instance.act(tick, position(session.player), action);
    return { tick, code };
  }

  personal(playerId: string) {
    const session = this.online.get(playerId);
    return session && this.game?.instance.personal(playerId, position(session.player));
  }

  project(playerId: string, shared: Snapshot): Snapshot {
    const game = this.game?.instance;
    if (game?.viewRadius === undefined) return shared;
    const observer = this.positions.get(playerId);
    if (!observer) throw new Error("Cannot project for a disconnected player");
    return {
      ...shared,
      onlineCount: this.positions.size,
      players: this.positions.nearby(observer, game.viewRadius),
      entities: game.nearby?.(observer, game.viewRadius) ?? [],
    };
  }

  advanceEmpty(ticks: number): void {
    if (this.online.size) throw new Error("Cannot skip time with players online");
    const to = this.tick + ticks;
    if (!Number.isSafeInteger(ticks) || ticks < 0 || !Number.isSafeInteger(to)) {
      throw new Error("Invalid elapsed ticks");
    }
    if (!ticks || !this.game?.instance.advanceEmpty) return;
    this.game.instance.advanceEmpty(this.tick, to);
    this.tick = to;
  }

  step(): number {
    this.tick++;
    for (const session of this.online.values()) {
      const { player, dx, dy } = session;
      if (!dx && !dy) continue;
      const scale = this.game?.instance.movementScale?.(this.tick, position(player)) ?? 1;
      const allowed = Number.isFinite(scale) ? Math.max(0, Math.min(1, scale)) : 0;
      player.x = clamp(player.x + dx * allowed);
      player.y = clamp(player.y + dy * allowed);
      this.positions.move(player.id, position(player));
      session.dx = 0;
      session.dy = 0;
    }
    this.game?.instance.step(this.tick, this.positions.all());
    return this.tick;
  }

  snapshot(): Snapshot {
    return {
      worldId: this.worldId,
      tick: this.tick,
      players: this.positions.all(),
      ...(this.game && { game: { id: this.game.id, state: this.game.instance.view() } }),
    };
  }

  save(): WorldSave {
    const base = {
      worldId: this.worldId,
      tick: this.tick,
      players: Array.from(this.playersByHash.values(), (player) => ({ ...player })),
    };
    if (!this.game) return { ...base, version: 1 };
    return { ...base, version: 2, game: { id: this.game.id, state: this.game.instance.save() } };
  }
}
