import type { Scenario } from "../src/contracts.js";

const RANGE = 20;
const REGROW = 100;
const INTERVAL = 20;
const BAG_SIZE = 3;

function survivor(id: string) {
  return { id, hunger: 70, thirst: 60, health: 100, berries: 0, elapsed: 0 };
}

type Survivor = ReturnType<typeof survivor>;

interface Stock {
  id: string;
  remaining: number;
  readyAt: number | null;
}

interface Resource extends Stock {
  kind: "bush" | "spring";
  x: number;
  y: number;
  capacity: number;
}

function bounded(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function fields(record: object, ...keys: string[]): boolean {
  return !!record && typeof record === "object" && Object.keys(record).length === keys.length &&
    keys.every(key => Object.hasOwn(record, key));
}

function restore(saved: object, tick: number, players: Map<string, Survivor>, nodes: Resource[]): void {
  const state = saved as { version: number; players: Survivor[]; nodes: Stock[] };
  if (!fields(state, "version", "players", "nodes") || state.version !== 1 ||
      !Array.isArray(state.players) || state.players.length !== players.size ||
      !Array.isArray(state.nodes) || state.nodes.length !== nodes.length) {
    throw new Error("Invalid island save");
  }

  const expected = new Set(players.keys());
  for (const p of state.players) {
    if (!fields(p, "id", "hunger", "thirst", "health", "berries", "elapsed") ||
        !expected.delete(p.id) || !bounded(p.hunger, 0, 100) || !bounded(p.thirst, 0, 100) ||
        !bounded(p.health, 1, 100) || !bounded(p.berries, 0, BAG_SIZE) ||
        !bounded(p.elapsed, 0, Math.min(tick, INTERVAL - 1))) {
      throw new Error("Invalid island survivor");
    }
    players.set(p.id, { ...p });
  }

  const resources = new Map(nodes.map(node => [node.id, node]));
  for (const stock of state.nodes) {
    if (!fields(stock, "id", "remaining", "readyAt")) throw new Error("Invalid island resource");
    const { id, remaining, readyAt } = stock;
    const node = resources.get(id);
    if (!node || !bounded(remaining, 0, node.capacity) ||
        (remaining > 0 ? readyAt !== null :
          readyAt === null || !bounded(readyAt, Math.max(REGROW, tick + 1), tick + REGROW))) {
      throw new Error("Invalid island resource or regrowth time");
    }
    resources.delete(id);
    node.remaining = remaining;
    node.readyAt = readyAt;
  }
}

export const island: Scenario = {
  id: "island",
  create({ tick, playerIds, saved }) {
    if (!Number.isSafeInteger(tick) || tick < 0) throw new Error("Invalid island tick");
    const nodes: Resource[] = [
      { id: "bush", kind: "bush", x: 390, y: 400, capacity: 1, remaining: 1, readyAt: null },
      { id: "spring", kind: "spring", x: 450, y: 400, capacity: 2, remaining: 2, readyAt: null },
    ];
    const players = new Map<string, Survivor>();
    function createPlayer(id: string): void {
      if (!id.trim() || players.has(id)) throw new Error("Invalid or duplicate island player");
      players.set(id, survivor(id));
    }
    function getPlayer(id: string): Survivor {
      const p = players.get(id);
      if (!p) throw new Error("Unknown island player");
      return p;
    }
    for (const id of playerIds) createPlayer(id);
    if (saved !== undefined) restore(saved, tick, players, nodes);

    return {
      createPlayer,
      step(tick, online) {
        for (const node of nodes) {
          if (node.readyAt !== null && tick >= node.readyAt) {
            node.remaining = node.capacity;
            node.readyAt = null;
          }
        }
        for (const { id } of online) {
          const p = getPlayer(id);
          // Partial intervals belong to the character, across disconnects and saves.
          if (++p.elapsed < INTERVAL) continue;
          p.elapsed = 0;
          p.hunger = Math.max(0, p.hunger - 1);
          p.thirst = Math.max(0, p.thirst - 2);
          if (p.hunger === 0 || p.thirst === 0) p.health -= 10;
          if (p.health <= 0) players.set(id, survivor(id));
        }
      },
      act(tick, player, { name, target }) {
        const p = getPlayer(player.id);
        if (name === "eat") {
          if (target !== undefined) return "invalid_target";
          if (p.hunger === 100) return "not_hungry";
          if (p.berries === 0) return "no_food";
          p.berries--;
          p.hunger = Math.min(100, p.hunger + 30);
          return "ok";
        }
        if (name !== "gather" && name !== "drink") return "invalid_action";
        const node = nodes.find(item => item.id === target);
        if (!node || node.kind !== (name === "gather" ? "bush" : "spring")) return "invalid_target";
        if (Math.hypot(player.x - node.x, player.y - node.y) > RANGE) return "too_far";
        if (node.remaining === 0) return "depleted";
        if (name === "gather") {
          if (p.berries >= BAG_SIZE) return "bag_full";
          p.berries++;
        } else {
          if (p.thirst === 100) return "not_thirsty";
          p.thirst = Math.min(100, p.thirst + 40);
        }
        if (--node.remaining === 0) node.readyAt = tick + REGROW;
        return "ok";
      },
      view() {
        return { nodes: nodes.map(node => ({ ...node })), range: RANGE };
      },
      personal(id) {
        const { hunger, thirst, health, berries } = getPlayer(id);
        return { hunger, thirst, health, berries };
      },
      save() {
        return {
          version: 1,
          players: Array.from(players.values(), p => ({ ...p })),
          nodes: nodes.map(({ id, remaining, readyAt }) => ({ id, remaining, readyAt })),
        };
      },
    };
  },
};
