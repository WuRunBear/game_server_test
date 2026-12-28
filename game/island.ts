import type { Point, Scenario } from "../src/contracts.js";
import { CYCLE, DAY, terrainAt, tideAt, weatherAt, weatherSeed } from "./environment.js";
import { createHomestead, GARDEN, SHELTER } from "./homestead.js";
import { createCamp } from "./camp.js";
import { createCoast, SITE as CRAB_SITE } from "./coast.js";
import { BAG_LIMITS } from "./items.js";
import { CHEST_HALF_SIZE, createObjects, VIEW_RADIUS } from "./objects.js";
import { createWildlife, WILDLIFE_SITES } from "./wildlife.js";
import {
  CAMP, INTERVAL, RANGE, bounded, fields, live, near, survivor, type Survivor,
} from "./survival.js";

const REGROW = 100;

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

function restore(saved: object, tick: number, players: Map<string, Survivor>, nodes: Resource[]) {
  const state = saved as {
    version: number; players: Survivor[]; nodes: Stock[]; camp?: object; home?: object; coast?: object; pot?: object;
    objects?: object; wildlife?: object;
  };
  if (!bounded(state?.version, 1, 7)) throw new Error("Invalid island version");
  const { version } = state;
  const rootKeys = ["version", "players", "nodes"];
  const keys = ["id", "hunger", "thirst", "health", "berries", "elapsed"];
  if (version >= 2) { rootKeys.push("camp"); keys.push("wood", "deaths"); }
  if (version >= 3) { rootKeys.push("home"); keys.push("warmth"); }
  if (version >= 4) { rootKeys.push("coast", "pot"); keys.push("crab"); }
  if (version >= 5) rootKeys.push("objects");
  if (version >= 6) rootKeys.push("wildlife");
  const resources = new Map(nodes.map(node => [node.id, node]));
  if (version === 1) resources.delete("driftwood");
  if (!fields(state, ...rootKeys) || (version >= 2 && !state.camp) ||
      (version >= 3 && !state.home) || (version >= 4 && (!state.coast || !state.pot)) ||
      (version >= 5 && !state.objects) || (version >= 6 && !state.wildlife) ||
      !Array.isArray(state.players) || state.players.length !== players.size ||
      !Array.isArray(state.nodes) || state.nodes.length !== resources.size) {
    throw new Error("Invalid island save");
  }

  const expected = new Set(players.keys());
  for (const p of state.players) {
    if (!fields(p, ...keys) || !expected.delete(p.id) ||
        !bounded(p.hunger, 0, 100) || !bounded(p.thirst, 0, 100) ||
        !bounded(p.health, 1, 100) || !bounded(p.berries, 0, BAG_LIMITS.berries) ||
        (version >= 4 && !bounded(p.crab, 0, BAG_LIMITS.crab)) ||
        (version >= 3 && !bounded(p.warmth, 0, 100)) ||
        (version >= 2 && (!bounded(p.wood, 0, BAG_LIMITS.wood) || !bounded(p.deaths, 0, Math.floor(tick / 20)))) ||
        !bounded(p.elapsed, 0, Math.min(tick, version >= 3 ? INTERVAL - 1 : 19))) {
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
  return state;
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
    const state = saved === undefined ? undefined : restore(saved, tick, players, nodes);
    const camp = createCamp(tick, state?.camp, state?.pot);
    const home = createHomestead(seed, tick, state?.home);
    const coast = createCoast(tick, state?.coast);
    const objects = createObjects([...nodes, CAMP, SHELTER, GARDEN, CRAB_SITE], state?.objects, WILDLIFE_SITES);
    const wildlife = createWildlife(seed, tick, objects.navigation(), state?.wildlife, state?.version === 6);

    function advanceEmpty(from: number, to: number): void {
      if (from !== tick || !Number.isSafeInteger(to) || to < from) throw new Error("Invalid island time range");
      home.advance(from, to);
      camp.advance(from, to);
      coast.advance(from, to);
      wildlife.advance(from, to);
      for (const node of nodes) {
        if (node.readyAt !== null && to >= node.readyAt) {
          node.remaining = node.capacity;
          node.readyAt = null;
        }
      }
      tick = to;
    }

    return {
      createPlayer,
      navigation: objects.navigation,
      viewRadius: VIEW_RADIUS,
      nearby(observer, radius) {
        return [...objects.nearby(observer, radius), ...wildlife.nearby(tick, observer, radius)];
      },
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
          live(p, player, tick, seed, home.sheltered(player), camp.lit());
          if (!p.health) players.set(p.id, survivor(p.id, p.deaths + 1));
        }
      },
      act(tick, player, action) {
        const p = getPlayer(player.id);
        if (action.name === "build" && action.target === "chest" &&
            wildlife.overlaps(tick, player, CHEST_HALF_SIZE)) return "occupied";
        const objectResult = objects.act(tick, player, action, p);
        if (objectResult !== undefined) {
          if (objectResult === "ok") wildlife.setNavigation(tick, objects.navigation());
          return objectResult;
        }
        const result = wildlife.act(player, action, p) ??
          home.act(tick, player, action, p) ?? camp.act(tick, player, action, p);
        if (result !== undefined) return result;
        const { name, target } = action;
        if (name === "eat") {
          if (target !== undefined) return "invalid_target";
          if (p.hunger === 100) return "not_hungry";
          if (p.berries === 0) return "no_food";
          p.berries--;
          p.hunger = Math.min(100, p.hunger + 30);
          return "ok";
        }
        if (name === "gather" && target === "crabs") return coast.gather(tick, player, p);
        if (name !== "gather" && name !== "drink") return "invalid_action";
        const node = nodes.find(item => item.id === target);
        if (!node || (name === "drink") !== (node.kind === "spring")) return "invalid_target";
        if (!near(player, node)) return "too_far";
        if (node.remaining === 0) return "depleted";
        if (name === "gather") {
          const item = node.kind === "bush" ? "berries" : "wood";
          if (p[item] >= BAG_LIMITS[item]) return "bag_full";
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
          navigation: { chestHalfSize: CHEST_HALF_SIZE },
          range: RANGE,
          weather: weatherAt(seed, tick),
          tide: tideAt(tick),
          crabs: coast.view(tick),
          ...home.view(tick),
          ...camp.view(tick),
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
          version: 7,
          wildlife: wildlife.save(),
          objects: objects.save(),
          home: home.save(),
          coast: coast.save(),
          ...camp.save(),
          players: Array.from(players.values(), p => ({ ...p })),
          nodes: nodes.map(({ id, remaining, readyAt }) => ({ id, remaining, readyAt })),
        };
      },
    };
  },
} satisfies Scenario;
