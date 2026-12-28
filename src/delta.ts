import type { Located, Snapshot } from "./contracts.js";

const FULL_INTERVAL = 100;

function byId(rows: Located[]) {
  return new Map(rows.map(row => [row.id, JSON.stringify(row)]));
}

// Retain just what went over the wire. A game is free to reuse and mutate its view objects.
function baseline(snapshot: Snapshot, self: object | undefined) {
  const game = new Map<string, string>();
  const state = snapshot.game?.state;
  if (state) {
    for (const [key, value] of Object.entries(state)) {
      const encoded = JSON.stringify(value);
      if (encoded !== undefined) game.set(key, encoded);
    }
  }
  return {
    tick: snapshot.tick, worldId: snapshot.worldId, onlineCount: snapshot.onlineCount,
    players: byId(snapshot.players), entities: snapshot.entities && byId(snapshot.entities),
    gameId: snapshot.game?.id, game, self: JSON.stringify(self),
    plain: state === undefined || (Object.getPrototypeOf(state) === Object.prototype && !("toJSON" in state)),
  };
}

type Baseline = ReturnType<typeof baseline>;

function changes(before: Map<string, string>, after: Map<string, string>, rows: Located[]) {
  const upsert = rows.filter(row => before.get(row.id) !== after.get(row.id));
  const remove = Array.from(before.keys()).filter(id => !after.has(id));
  if (!upsert.length && !remove.length) return undefined;
  return { ...(upsert.length && { upsert }), ...(remove.length && { remove }) };
}

function canPatch(before: Baseline, after: Baseline) {
  if (before.tick + 1 !== after.tick || before.worldId !== after.worldId || before.gameId !== after.gameId ||
      !!before.entities !== !!after.entities || (before.self !== undefined && after.self === undefined) ||
      (before.onlineCount !== undefined && after.onlineCount === undefined)) return false;
  // Patch plain records only. Dropping a key always sends a replacement snapshot.
  if (!before.plain || !after.plain) return false;
  for (const key of before.game.keys()) if (!after.game.has(key)) return false;
  return true;
}

/** One stream per connection, always downstream of the observer's visibility filter. */
export class DeltaStream {
  private previous?: Baseline;
  private fullAt = 0;

  reset(snapshot: Snapshot, self: object | undefined): void {
    this.previous = baseline(snapshot, self);
    this.fullAt = snapshot.tick;
  }

  encode(snapshot: Snapshot, self: object | undefined): string {
    const before = this.previous;
    const after = baseline(snapshot, self);
    this.previous = after;
    if (!before || snapshot.tick - this.fullAt >= FULL_INTERVAL || !canPatch(before, after)) {
      this.fullAt = snapshot.tick;
      return JSON.stringify({ type: "state", snapshot, self });
    }
    const changed = Object.entries(snapshot.game?.state ?? {}).filter(([key]) => before.game.get(key) !== after.game.get(key));
    return JSON.stringify({
      type: "delta", from: before.tick, tick: after.tick,
      players: changes(before.players, after.players, snapshot.players),
      entities: before.entities && after.entities && snapshot.entities &&
        changes(before.entities, after.entities, snapshot.entities),
      onlineCount: before.onlineCount !== after.onlineCount ? after.onlineCount : undefined,
      game: changed.length ? Object.fromEntries(changed) : undefined,
      self: before.self !== after.self ? self : undefined,
    });
  }
}
