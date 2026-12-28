import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EntitySpace } from "./space.js";
import {
  SPEED,
  TICK_MS,
  WORLD_SIZE,
  checkedWorldSize,
  inWorld,
  type Action,
  type Game,
  type Gateway,
  type Move,
  type Navigation,
  type PlayerView,
  type Point,
  type Scenario,
  type SavedPlayer,
  type Snapshot,
  type WorldSave,
} from "./contracts.js";

type Session = {
  player: SavedPlayer;
  lastSeq: number;
  lastAction: number;
  pending?: Move;
  route?: { map: Navigation; destination: Point; steps: readonly Point[]; next: number };
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function position({ id, x, y }: PlayerView): PlayerView {
  return { id, x, y };
}

function nextWaypoint(session: Session, map: Navigation, goal: Point): Point | undefined {
  const { player } = session;
  let plan = session.route;
  if (!plan || plan.map !== map || plan.destination.x !== goal.x || plan.destination.y !== goal.y) {
    const destination = { x: goal.x, y: goal.y };
    plan = { map, destination, steps: map.route(position(player), destination), next: 0 };
    session.route = plan;
  }
  while (plan.next < plan.steps.length) {
    const step = plan.steps[plan.next]!;
    if (step.x !== player.x || step.y !== player.y) return step;
    plan.next++;
  }
  return undefined;
}

export class World implements Gateway {
  private readonly game?: { id: string; instance: Game };
  private readonly worldId: string;
  private readonly size: number;
  private tick = 0;
  private readonly playersByHash = new Map<string, SavedPlayer>();
  private readonly online = new Map<string, Session>();
  private readonly positions: EntitySpace<PlayerView>;

  constructor(worldId: string, saved?: WorldSave, scenario?: Scenario) {
    if (!worldId.trim()) throw new Error("Invalid world ID");
    this.worldId = worldId;
    this.size = checkedWorldSize(scenario?.size);
    this.positions = new EntitySpace<PlayerView>(this.size);
    if (saved) {
      if (saved.worldId !== worldId || (saved.version === 1 && "size" in saved) ||
          checkedWorldSize(saved.size) !== this.size ||
          (scenario ? saved.version !== 2 || saved.game.id !== scenario.id : saved.version !== 1)) {
        throw new Error("Incompatible world save or scenario");
      }
      this.tick = saved.tick;
      for (const { id, tokenHash, x, y } of saved.players) {
        if (!inWorld({ x, y }, this.size)) throw new Error("Invalid saved player position");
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
      player = { id: randomUUID(), tokenHash, x: this.size / 2, y: this.size / 2 };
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
    this.online.set(player.id, { player, lastSeq: 0, lastAction: 0 });
    return { playerId: player.id, token };
  }

  disconnect(playerId: string): void {
    this.positions.remove(playerId);
    this.online.delete(playerId);
  }

  move(playerId: string, input: Move): boolean {
    const session = this.online.get(playerId);
    if (!session || !input) return false;
    const { seq, x, y, toward } = input;
    if (!Number.isSafeInteger(seq) || seq <= session.lastSeq || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (toward === true) {
      if (x < 0 || y < 0 || x > this.size || y > this.size) return false;
    } else if (toward !== undefined || Math.abs(x) > 1 || Math.abs(y) > 1) return false;
    session.lastSeq = seq;
    session.pending = toward ? { seq, x, y, toward } : { seq, x, y };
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

  private clamp(value: number): number {
    return Math.max(0, Math.min(this.size, value));
  }

  private moveOneStep(session: Session, map: Navigation | undefined): void {
    const { player, pending } = session;
    if (session.route && session.route.map !== map) delete session.route;
    if (!pending) return;
    delete session.pending;
    const game = this.game?.instance;
    const from = position(player);
    const scale = game?.movementScale?.(this.tick, from) ?? 1;
    const budget = SPEED * TICK_MS / 1000 * (Number.isFinite(scale) ? Math.max(0, Math.min(1, scale)) : 0);
    let goal: Point;
    if (pending.toward) {
      // Only the final request in a tick can trigger a route search. Never skip a corner.
      const step = map ? nextWaypoint(session, map, pending) : pending;
      if (!step) return;
      const dx = step.x - from.x, dy = step.y - from.y;
      const distance = Math.hypot(dx, dy);
      goal = distance <= budget ? step : {
        x: from.x + dx * (budget / distance), y: from.y + dy * (budget / distance),
      };
    } else {
      delete session.route;
      const factor = budget / Math.max(1, Math.hypot(pending.x, pending.y));
      goal = { x: this.clamp(from.x + pending.x * factor), y: this.clamp(from.y + pending.y * factor) };
    }
    const end = map?.clip(from, goal) ?? goal;
    player.x = this.clamp(end.x);
    player.y = this.clamp(end.y);
    this.positions.move(player.id, position(player));
  }

  step(): number {
    this.tick++;
    const map = this.game?.instance.navigation?.();
    for (const session of this.online.values()) this.moveOneStep(session, map);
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
    return {
      ...base, version: 2, ...(this.size !== WORLD_SIZE && { size: this.size }),
      game: { id: this.game.id, state: this.game.instance.save() },
    };
  }
}
