import type { Scenario } from "../src/contracts.js";
import { CYCLE, DAY, terrainAt, tideAt, weatherAt, weatherSeed } from "./environment.js";

const RANGE = 20;
const REGROW = 100;
const INTERVAL = 20;
const BAG_SIZE = 3;
const BURN = 800;
const CAMP = { id: "camp", x: 450, y: 450 };

function survivor(id: string, deaths = 0) {
  return { id, hunger: 70, thirst: 60, health: 100, berries: 0, wood: 0, deaths, elapsed: 0 };
}

type Survivor = ReturnType<typeof survivor>;
type Camp = { litUntil: number | null; dawns: number };
type Point = { x: number; y: number };

interface Stock {
  id: string;
  remaining: number;
  readyAt: number | null;
}

interface Resource extends Stock, Point {
  kind: "bush" | "spring" | "driftwood";
  capacity: number;
}

function resource(kind: Resource["kind"], x: number, y: number, capacity: number): Resource {
  return { id: kind, kind, x, y, capacity, remaining: capacity, readyAt: null };
}

function near(player: Point, target: Point): boolean {
  return Math.hypot(player.x - target.x, player.y - target.y) <= RANGE;
}

function bounded(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function fields(record: object, ...keys: string[]): boolean {
  return !!record && typeof record === "object" && Object.keys(record).length === keys.length &&
    keys.every(key => Object.hasOwn(record, key));
}

function restore(saved: object, tick: number, players: Map<string, Survivor>, nodes: Resource[]): Camp {
  const state = saved as { version: number; players: Survivor[]; nodes: Stock[]; camp: Camp };
  const legacy = state?.version === 1;
  const resources = new Map(nodes.map(node => [node.id, node]));
  if (legacy) resources.delete("driftwood");
  if ((!legacy && state?.version !== 2) ||
      !fields(state, "version", "players", "nodes", ...(legacy ? [] : ["camp"])) ||
      !Array.isArray(state.players) || state.players.length !== players.size ||
      !Array.isArray(state.nodes) || state.nodes.length !== resources.size) {
    throw new Error("Invalid island save");
  }

  const expected = new Set(players.keys());
  const keys = ["id", "hunger", "thirst", "health", "berries", "elapsed"];
  if (!legacy) keys.push("wood", "deaths");
  for (const p of state.players) {
    if (!fields(p, ...keys) || !expected.delete(p.id) ||
        !bounded(p.hunger, 0, 100) || !bounded(p.thirst, 0, 100) ||
        !bounded(p.health, 1, 100) || !bounded(p.berries, 0, BAG_SIZE) ||
        (!legacy && (!bounded(p.wood, 0, BAG_SIZE) || !bounded(p.deaths, 0, Math.floor(tick / INTERVAL)))) ||
        !bounded(p.elapsed, 0, Math.min(tick, INTERVAL - 1))) {
      throw new Error("Invalid island survivor");
    }
    players.set(p.id, { ...survivor(p.id), ...p });
  }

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
  if (legacy) return { litUntil: null, dawns: 0 };
  const { camp } = state;
  if (!fields(camp, "litUntil", "dawns") || !bounded(camp.dawns, 0, Math.floor(tick / CYCLE)) ||
      (camp.litUntil !== null && !bounded(camp.litUntil, Math.max(BURN, tick + 1), tick + 2 * BURN))) {
    throw new Error("Invalid island camp");
  }
  return { ...camp };
}

export const island = {
  id: "island",
  create({ worldId = "island", tick, playerIds, saved }) {
    if (!Number.isSafeInteger(tick) || tick < 0) throw new Error("Invalid island tick");
    const seed = weatherSeed(worldId);
    const nodes = [
      resource("bush", 390, 400, 1),
      resource("spring", 450, 400, 2),
      resource("driftwood", 400, 450, 2),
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
    const camp: Camp = saved === undefined ? { litUntil: null, dawns: 0 } : restore(saved, tick, players, nodes);

    function advanceEmpty(from: number, to: number): void {
      if (from !== tick || !Number.isSafeInteger(to) || to < from) throw new Error("Invalid island time range");
      for (const node of nodes) {
        if (node.readyAt !== null && to >= node.readyAt) {
          node.remaining = node.capacity;
          node.readyAt = null;
        }
      }
      if (camp.litUntil !== null) {
        // Count dawns in (from, to] strictly before the fire expires.
        const lastLit = Math.min(to, camp.litUntil - 1);
        camp.dawns += Math.floor(lastLit / CYCLE) - Math.floor(from / CYCLE);
        if (to >= camp.litUntil) camp.litUntil = null;
      }
      tick = to;
    }

    return {
      createPlayer,
      movementScale(at, player) {
        const terrain = terrainAt(player, at);
        return terrain === "sea" ? 0.45 : terrain === "shallows" ? 0.7 : 1;
      },
      advanceEmpty,
      step(nextTick, online) {
        advanceEmpty(tick, nextTick);
        for (const player of online) {
          const p = getPlayer(player.id);
          // Partial intervals belong to the character, across disconnects and saves.
          if (++p.elapsed < INTERVAL) continue;
          p.elapsed = 0;
          p.hunger = Math.max(0, p.hunger - 1);
          p.thirst = Math.max(0, p.thirst - 2);
          if (p.hunger === 0 || p.thirst === 0) {
            p.health -= 10;
            if (p.health <= 0) players.set(p.id, survivor(p.id, p.deaths + 1));
          } else if (camp.litUntil !== null && near(player, CAMP)) {
            p.health = Math.min(100, p.health + 5);
          }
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
        if (name === "fuel") {
          if (target !== CAMP.id) return "invalid_target";
          if (!near(player, CAMP)) return "too_far";
          if (!p.wood) return "no_wood";
          const extended = (camp.litUntil ?? tick) + BURN;
          if (extended - tick > 2 * BURN) return "fire_full";
          p.wood--;
          camp.litUntil = extended;
          return "ok";
        }
        if (name !== "gather" && name !== "drink") return "invalid_action";
        const node = nodes.find(item => item.id === target);
        if (!node || (name === "drink") !== (node.kind === "spring")) return "invalid_target";
        if (!near(player, node)) return "too_far";
        if (node.remaining === 0) return "depleted";
        if (name === "gather") {
          const item = node.kind === "bush" ? "berries" : "wood";
          if (p[item] >= BAG_SIZE) return "bag_full";
          p[item]++;
        } else {
          if (p.thirst === 100) return "not_thirsty";
          p.thirst = Math.min(100, p.thirst + 40);
        }
        if (--node.remaining === 0) node.readyAt = tick + REGROW;
        return "ok";
      },
      view() {
        const elapsed = tick % CYCLE;
        const day = elapsed < DAY;
        return {
          nodes: nodes.map(node => ({ ...node })),
          range: RANGE,
          weather: weatherAt(seed, tick),
          tide: tideAt(tick),
          camp: { ...CAMP, ...camp },
          phase: day ? "day" : "night",
          nextPhaseAt: tick - elapsed + (day ? DAY : CYCLE),
        };
      },
      personal(playerId, position?: Point) {
        const { id, elapsed, ...status } = getPlayer(playerId);
        return { ...status, terrain: position ? terrainAt(position, tick) : "land" };
      },
      save() {
        return {
          version: 2,
          camp: { ...camp },
          players: Array.from(players.values(), p => ({ ...p })),
          nodes: nodes.map(({ id, remaining, readyAt }) => ({ id, remaining, readyAt })),
        };
      },
    };
  },
} satisfies Scenario;
