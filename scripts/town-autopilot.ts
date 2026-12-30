/**
 * Standalone autonomous town visitor bot.
 *
 * Connects to a running town world over WebSocket through the generated
 * TypeScript SDK and plays as a real participant: it reads the town map/content
 * events, locates its bound visitor entity, steers around non-walkable tiles
 * with 8-neighbor BFS over the map legend's walkable flags, visits places/POIs
 * and named regions, periodically says a short bilingual chat line and reports
 * a machine-readable summary of what it saw and did.
 *
 * The server stays authoritative: the bot only sends ordinary `move {dx,dy}`
 * unit intents and `say {text}` commands at a bounded rate (default ~5 Hz
 * decisions, one command per decision) and never mutates world state directly.
 *
 * Usage:
 *   pnpm agent:town --url ws://127.0.0.1:3000 --duration 30
 *   pnpm agent:town -- --url ws://127.0.0.1:3000 --duration 30 --json
 *   pnpm agent:town --url ws://127.0.0.1:3000 --world-id alpha --participant-key bot-1
 *   WORLD_TOKEN=... pnpm agent:town --url ws://127.0.0.1:3000
 *   pnpm tsx scripts/town-autopilot.ts --help
 *
 * Exit codes:
 *   0  joined and ended by duration or SIGINT/SIGTERM
 *   1  connection failure/timeout, join rejected, or unexpected disconnect
 *   2  invalid CLI arguments
 *
 * Security: the hello token (--token / WORLD_TOKEN / AUTH_TOKEN) is never
 * logged and never included in the summary; log/error strings are redacted.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { WorldClient, type WebSocketCtor } from "../sdk/ts/WorldClient.js";
import {
  PARTICIPANT_KEY_MAX,
  PARTICIPANT_KEY_MIN,
  TOKEN_MAX,
  TOKEN_MIN,
  worldUrl,
  type CommandResultMessage,
  type ErrorMessage,
  type RejectMessage,
  type StateMessage,
  type WelcomeMessage,
  type WireEvent,
  type WireTransform,
} from "../sdk/ts/protocol.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_WORLD_URL = "ws://127.0.0.1:3000";
const DEFAULT_DURATION_SEC = 30;
const DEFAULT_DURATION_MS = 30_000;
const DEFAULT_INTERVAL_MS = 200;
const MIN_INTERVAL_MS = 50;
const MAX_INTERVAL_MS = 60_000;
const MIN_DURATION_SEC = 1;
const MAX_DURATION_SEC = 3600;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const MAX_CONNECT_TIMEOUT_MS = 600_000;
const CLOSE_WAIT_MS = 300;
const CHAT_FIRST_DELAY_MS = 400;
const CHAT_INTERVAL_MS = 8000;
const CHAT_MAX_LENGTH = 120;
const CHAT_LABEL_MAX_LENGTH = 24;
const ARRIVAL_RADIUS = 1.25;
const PLACE_VISIT_RADIUS = 1.5;
const STOP_DISTANCE = 0.2;
const MAX_TARGET_RETRIES = 8;
const MAX_PENDING_COMMANDS = 6;
const MOVE_DIRECTION_EPSILON = 0.02;
const MOVE_REFRESH_MS = 2000;
/**
 * Matches town `VISITOR_STEP` at the default legacy 2400-ticks/day scale
 * (tiles/tick at full move intent). At a scaled realtime day the server step
 * is smaller; this only affects the final deceleration heuristic (the bot
 * still steers toward the waypoint and stops within ARRIVAL_RADIUS).
 */
const TOWN_VISITOR_STEP = 0.7;
const MIN_STEER_MAGNITUDE = 0.1;

const TOWN_DIRECTIONS_8: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];

/** Fallback town tile walkability when a map payload has no legend entry. */
export const DEFAULT_TOWN_TILE_WALKABILITY: Readonly<Record<number, boolean>> = {
  0: false, // water
  1: true, // grass
  2: true, // road
  3: true, // plaza
  4: true, // forest
  5: true, // farmland
  6: true, // pasture
  7: false, // building
  8: true, // door
  9: true, // sand
  10: true, // bridge
  11: true, // deep_forest
  12: true, // meadow
  13: true, // wetland
  14: true, // rock
  15: true, // orchard
  16: true, // trail
};

const TOWN_ANIMAL_KINDS: ReadonlySet<string> = new Set([
  "deer",
  "rabbit",
  "fox",
  "wolf",
  "bird",
  "dog",
  "cat",
  "cow",
  "sheep",
  "chicken",
  "horse",
]);

// ---------------------------------------------------------------------------
// Pure map / steering helpers (exported for tests)
// ---------------------------------------------------------------------------

export interface TownPosition {
  x: number;
  y: number;
}

export interface TownLegendEntry {
  name?: string;
  label?: string;
  zh?: string;
  walkable?: boolean;
  cost?: number;
}

export interface TownPlace {
  id: string;
  kind: "building" | "poi";
  type: string;
  name: string;
  tileX: number;
  tileY: number;
  x: number;
  y: number;
}

export interface TownRegion {
  id: string;
  name: string;
  zh?: string;
  type: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface TownMapModel {
  width: number;
  height: number;
  tiles: number[];
  space: string;
  game: string | null;
  legend: Record<string, TownLegendEntry>;
  tileNames: Record<string, string>;
  places: TownPlace[];
  regions: TownRegion[];
  spawn: TownPosition | null;
}

export interface TownContentModel {
  game: string | null;
  placeNames: Record<string, string>;
  roleIds: string[];
}

export interface TownTarget {
  /** Namespaced id: "place:<id>" or "region:<id>". */
  key: string;
  id: string;
  kind: "building" | "poi" | "region";
  type: string;
  name: string;
  x: number;
  y: number;
  tileX: number;
  tileY: number;
}

export interface TownStep {
  dx: number;
  dy: number;
  arrived: boolean;
  reachable: boolean;
  /** The point this step steers toward (next waypoint tile center or target). */
  waypoint?: TownPosition;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function readTransform(raw: unknown): WireTransform | null {
  if (!isPlainRecord(raw)) return null;
  const x = readNumber(raw.x);
  const y = readNumber(raw.y);
  if (x === null || y === null) return null;
  const space =
    typeof raw.space === "string" && raw.space.length > 0 ? raw.space : "default";
  return { x, y, space };
}

function readLegendEntry(raw: unknown): TownLegendEntry | null {
  if (typeof raw === "string" && raw.length > 0) return { name: raw };
  if (!isPlainRecord(raw)) return null;
  const entry: TownLegendEntry = {};
  if (typeof raw.name === "string" && raw.name.length > 0) entry.name = raw.name;
  if (typeof raw.label === "string" && raw.label.length > 0) entry.label = raw.label;
  if (typeof raw.zh === "string" && raw.zh.length > 0) entry.zh = raw.zh;
  if (typeof raw.walkable === "boolean") entry.walkable = raw.walkable;
  const cost = readNumber(raw.cost);
  if (cost !== null) entry.cost = cost;
  return entry;
}

function parsePlaces(payload: Record<string, unknown>): TownPlace[] {
  const places: TownPlace[] = [];
  const seen = new Set<string>();
  const addPlace = (
    idRaw: unknown,
    kindRaw: unknown,
    typeRaw: unknown,
    nameRaw: unknown,
    tileXRaw: number | null,
    tileYRaw: number | null,
    kindHint?: "building" | "poi",
  ): void => {
    if (typeof idRaw !== "string" || idRaw.length === 0) return;
    if (seen.has(idRaw)) return;
    if (tileXRaw === null || tileYRaw === null) return;
    const tileX = Math.floor(tileXRaw);
    const tileY = Math.floor(tileYRaw);
    const kind: "building" | "poi" =
      kindRaw === "poi" || kindRaw === "building"
        ? kindRaw
        : kindHint ?? "poi";
    const type = typeof typeRaw === "string" && typeRaw.length > 0 ? typeRaw : kind;
    const name =
      typeof nameRaw === "string" && nameRaw.length > 0 ? nameRaw : idRaw;
    seen.add(idRaw);
    places.push({
      id: idRaw,
      kind,
      type,
      name,
      tileX,
      tileY,
      x: tileX + 0.5,
      y: tileY + 0.5,
    });
  };

  if (Array.isArray(payload.places)) {
    for (const raw of payload.places) {
      if (!isPlainRecord(raw)) continue;
      const door = isPlainRecord(raw.door) ? raw.door : null;
      const tileX =
        readNumber(raw.tileX) ?? (door !== null ? readNumber(door.x) : null) ?? readNumber(raw.x);
      const tileY =
        readNumber(raw.tileY) ?? (door !== null ? readNumber(door.y) : null) ?? readNumber(raw.y);
      addPlace(raw.id, raw.kind, raw.type, raw.name, tileX, tileY);
    }
  }
  if (places.length === 0) {
    if (Array.isArray(payload.buildings)) {
      for (const raw of payload.buildings) {
        if (!isPlainRecord(raw)) continue;
        const door = isPlainRecord(raw.door) ? raw.door : null;
        let tileX = door !== null ? readNumber(door.x) : null;
        let tileY = door !== null ? readNumber(door.y) : null;
        if (tileX === null || tileY === null) {
          const bx = readNumber(raw.x);
          const by = readNumber(raw.y);
          const bw = readNumber(raw.w) ?? 1;
          const bh = readNumber(raw.h) ?? 1;
          if (bx !== null && by !== null) {
            tileX = Math.floor(bx + bw / 2);
            tileY = Math.floor(by + bh / 2);
          }
        }
        addPlace(raw.id, "building", raw.type, raw.name, tileX, tileY, "building");
      }
    }
    if (Array.isArray(payload.pois)) {
      for (const raw of payload.pois) {
        if (!isPlainRecord(raw)) continue;
        const door = isPlainRecord(raw.door) ? raw.door : null;
        const tileX =
          (door !== null ? readNumber(door.x) : null) ?? readNumber(raw.x);
        const tileY =
          (door !== null ? readNumber(door.y) : null) ?? readNumber(raw.y);
        addPlace(raw.id, "poi", raw.type, raw.name, tileX, tileY, "poi");
      }
    }
  }
  return places;
}

function parseRegions(payload: Record<string, unknown>): TownRegion[] {
  const regions: TownRegion[] = [];
  if (!Array.isArray(payload.regions)) return regions;
  for (const raw of payload.regions) {
    if (!isPlainRecord(raw)) continue;
    if (typeof raw.id !== "string" || raw.id.length === 0) continue;
    const x0 = readNumber(raw.x0);
    const y0 = readNumber(raw.y0);
    const x1 = readNumber(raw.x1);
    const y1 = readNumber(raw.y1);
    if (x0 === null || y0 === null || x1 === null || y1 === null) continue;
    const region: TownRegion = {
      id: raw.id,
      name: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : raw.id,
      type: typeof raw.type === "string" && raw.type.length > 0 ? raw.type : "region",
      x0: Math.floor(Math.min(x0, x1)),
      y0: Math.floor(Math.min(y0, y1)),
      x1: Math.floor(Math.max(x0, x1)),
      y1: Math.floor(Math.max(y0, y1)),
    };
    if (typeof raw.zh === "string" && raw.zh.length > 0) region.zh = raw.zh;
    regions.push(region);
  }
  return regions;
}

export function parseTownMapPayload(payload: unknown): TownMapModel | null {
  if (!isPlainRecord(payload)) return null;
  const width = payload.width;
  const height = payload.height;
  if (typeof width !== "number" || !Number.isInteger(width) || width <= 0) return null;
  if (typeof height !== "number" || !Number.isInteger(height) || height <= 0) return null;
  if (width * height > 1_000_000) return null;
  const tilesRaw = payload.tiles;
  if (!Array.isArray(tilesRaw) || tilesRaw.length < width * height) return null;
  const tiles: number[] = new Array<number>(width * height);
  for (let index = 0; index < tiles.length; index += 1) {
    const value = tilesRaw[index];
    tiles[index] = typeof value === "number" && Number.isFinite(value) ? value : -1;
  }

  const legend: Record<string, TownLegendEntry> = {};
  if (isPlainRecord(payload.legend)) {
    for (const [code, raw] of Object.entries(payload.legend)) {
      const entry = readLegendEntry(raw);
      if (entry !== null) legend[code] = entry;
    }
  }
  const tileNames: Record<string, string> = {};
  if (isPlainRecord(payload.biomes)) {
    for (const [code, raw] of Object.entries(payload.biomes)) {
      if (typeof raw === "string" && raw.length > 0) tileNames[code] = raw;
    }
  }
  for (const [code, entry] of Object.entries(legend)) {
    const name = entry.name ?? entry.label;
    if (typeof name === "string" && name.length > 0) tileNames[code] = name;
  }

  const spawnRaw = isPlainRecord(payload.spawn) ? payload.spawn : null;
  const spawnX = spawnRaw !== null ? readNumber(spawnRaw.x) : null;
  const spawnY = spawnRaw !== null ? readNumber(spawnRaw.y) : null;
  const spawn =
    spawnX !== null && spawnY !== null ? { x: spawnX, y: spawnY } : null;

  return {
    width,
    height,
    tiles,
    space:
      typeof payload.space === "string" && payload.space.length > 0
        ? payload.space
        : "default",
    game: typeof payload.game === "string" && payload.game.length > 0 ? payload.game : null,
    legend,
    tileNames,
    places: parsePlaces(payload),
    regions: parseRegions(payload),
    spawn,
  };
}

export function parseTownContentPayload(payload: unknown): TownContentModel | null {
  if (!isPlainRecord(payload)) return null;
  const placeNames: Record<string, string> = {};
  if (Array.isArray(payload.places)) {
    for (const raw of payload.places) {
      if (!isPlainRecord(raw)) continue;
      if (typeof raw.id === "string" && typeof raw.name === "string") {
        placeNames[raw.id] = raw.name;
      }
    }
  }
  const roleIds: string[] = [];
  if (Array.isArray(payload.roles)) {
    for (const raw of payload.roles) {
      if (isPlainRecord(raw) && typeof raw.id === "string") roleIds.push(raw.id);
    }
  }
  return {
    game: typeof payload.game === "string" && payload.game.length > 0 ? payload.game : null,
    placeNames,
    roleIds,
  };
}

export function isWalkableTileCode(
  code: number,
  legend?: Readonly<Record<string, TownLegendEntry>> | null,
): boolean {
  if (typeof code !== "number" || !Number.isFinite(code)) return false;
  if (legend !== undefined && legend !== null) {
    const entry = legend[String(code)];
    if (entry !== undefined && typeof entry.walkable === "boolean") return entry.walkable;
  }
  return DEFAULT_TOWN_TILE_WALKABILITY[code] === true;
}

export function isWalkableAt(map: TownMapModel, tx: number, ty: number): boolean {
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) return false;
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  const code = map.tiles[ty * map.width + tx];
  if (typeof code !== "number") return false;
  return isWalkableTileCode(code, map.legend);
}

export function findNearestWalkableTile(
  map: TownMapModel,
  tx: number,
  ty: number,
  maxRadius = 8,
): { tileX: number; tileY: number; x: number; y: number } | null {
  if (!Number.isFinite(tx) || !Number.isFinite(ty)) return null;
  const centerX = Math.floor(tx);
  const centerY = Math.floor(ty);
  const radius = Math.max(0, Math.floor(maxRadius));
  for (let r = 0; r <= radius; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = centerX + dx;
        const y = centerY + dy;
        if (!isWalkableAt(map, x, y)) continue;
        return { tileX: x, tileY: y, x: x + 0.5, y: y + 0.5 };
      }
    }
  }
  return null;
}

/**
 * One movement step toward `target`: an 8-neighbor BFS over walkable tiles
 * (using the map legend's walkable flags, with corner checks) steers to the
 * next waypoint tile center, or directly to the target in the final tile.
 * Without a map this is a direct unit vector.
 */
export function nextTownStepToward(
  map: TownMapModel | null | undefined,
  from: TownPosition,
  target: TownPosition,
  options: { stopDistance?: number } = {},
): TownStep {
  const stopDistance = options.stopDistance ?? 0;
  const totalDx = target.x - from.x;
  const totalDy = target.y - from.y;
  const distance = Math.hypot(totalDx, totalDy);
  if (!Number.isFinite(distance)) {
    return { dx: 0, dy: 0, arrived: false, reachable: false };
  }
  if (distance <= stopDistance || distance <= 1e-9) {
    return { dx: 0, dy: 0, arrived: true, reachable: true };
  }
  if (
    !map ||
    map.width <= 0 ||
    map.height <= 0 ||
    map.tiles.length < map.width * map.height
  ) {
    return {
      dx: totalDx / distance,
      dy: totalDy / distance,
      arrived: false,
      reachable: true,
      waypoint: { x: target.x, y: target.y },
    };
  }
  const startTx = Math.floor(from.x);
  const startTy = Math.floor(from.y);
  const goalTx = Math.floor(target.x);
  const goalTy = Math.floor(target.y);
  if (!isWalkableAt(map, goalTx, goalTy)) {
    return { dx: 0, dy: 0, arrived: false, reachable: false };
  }
  if (startTx === goalTx && startTy === goalTy) {
    return {
      dx: totalDx / distance,
      dy: totalDy / distance,
      arrived: false,
      reachable: true,
      waypoint: { x: target.x, y: target.y },
    };
  }
  if (startTx < 0 || startTy < 0 || startTx >= map.width || startTy >= map.height) {
    return { dx: 0, dy: 0, arrived: false, reachable: false };
  }

  const width = map.width;
  const height = map.height;
  const size = width * height;
  const prev = new Int32Array(size);
  prev.fill(-1);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  const startIdx = startTy * width + startTx;
  const goalIdx = goalTy * width + goalTx;
  prev[startIdx] = startIdx;
  queue[tail++] = startIdx;

  let found = false;
  while (head < tail && !found) {
    const idx = queue[head++]!;
    const tx = idx % width;
    const ty = Math.floor(idx / width);
    for (const [ox, oy] of TOWN_DIRECTIONS_8) {
      const nx = tx + ox;
      const ny = ty + oy;
      if (!isWalkableAt(map, nx, ny)) continue;
      if (ox !== 0 && oy !== 0) {
        if (!isWalkableAt(map, tx + ox, ty) || !isWalkableAt(map, tx, ty + oy)) continue;
      }
      const nextIdx = ny * width + nx;
      if (prev[nextIdx] !== -1) continue;
      prev[nextIdx] = idx;
      queue[tail++] = nextIdx;
      if (nextIdx === goalIdx) {
        found = true;
        break;
      }
    }
  }
  if (!found) return { dx: 0, dy: 0, arrived: false, reachable: false };

  // Walk back from the goal until the parent is the start tile; that node is
  // the next waypoint on the shortest path.
  let cursor = goalIdx;
  let guard = 0;
  while (prev[cursor] !== startIdx && cursor !== startIdx && guard <= size) {
    const parent = prev[cursor];
    if (parent === undefined || parent < 0 || parent === cursor) break;
    cursor = parent;
    guard += 1;
  }
  if (cursor === startIdx && prev[goalIdx] !== startIdx) {
    return {
      dx: totalDx / distance,
      dy: totalDy / distance,
      arrived: false,
      reachable: true,
      waypoint: { x: target.x, y: target.y },
    };
  }
  const nextIdx = cursor;
  let steerX: number;
  let steerY: number;
  if (nextIdx === goalIdx) {
    steerX = target.x;
    steerY = target.y;
  } else {
    steerX = (nextIdx % width) + 0.5;
    steerY = Math.floor(nextIdx / width) + 0.5;
  }
  const stepDx = steerX - from.x;
  const stepDy = steerY - from.y;
  const stepLength = Math.hypot(stepDx, stepDy);
  if (stepLength <= 1e-6) {
    return {
      dx: totalDx / distance,
      dy: totalDy / distance,
      arrived: false,
      reachable: true,
      waypoint: { x: target.x, y: target.y },
    };
  }
  return {
    dx: stepDx / stepLength,
    dy: stepDy / stepLength,
    arrived: false,
    reachable: true,
    waypoint: { x: steerX, y: steerY },
  };
}

/** Most specific named region containing the tile at (x, y), or null. */
export function regionAt(map: TownMapModel, x: number, y: number): TownRegion | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  let best: TownRegion | null = null;
  let bestArea = Infinity;
  for (const region of map.regions) {
    if (tx < region.x0 || tx > region.x1 || ty < region.y0 || ty > region.y1) continue;
    const area = (region.x1 - region.x0 + 1) * (region.y1 - region.y0 + 1);
    if (area < bestArea) {
      best = region;
      bestArea = area;
    }
  }
  return best;
}

/** Build steerable targets for all places (building doors + POIs) and regions. */
export function buildTownTargets(map: TownMapModel): TownTarget[] {
  const targets: TownTarget[] = [];
  const seen = new Set<string>();
  for (const place of map.places) {
    let tileX = place.tileX;
    let tileY = place.tileY;
    let x = place.x;
    let y = place.y;
    if (!isWalkableAt(map, tileX, tileY)) {
      const nearest = findNearestWalkableTile(map, tileX, tileY, 4);
      if (nearest === null) continue;
      tileX = nearest.tileX;
      tileY = nearest.tileY;
      x = nearest.x;
      y = nearest.y;
    }
    const key = `place:${place.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      key,
      id: place.id,
      kind: place.kind,
      type: place.type,
      name: place.name,
      x,
      y,
      tileX,
      tileY,
    });
  }
  for (const region of map.regions) {
    const centerX = Math.floor((region.x0 + region.x1) / 2);
    const centerY = Math.floor((region.y0 + region.y1) / 2);
    const nearest = findNearestWalkableTile(map, centerX, centerY, 16);
    if (nearest === null) continue;
    const key = `region:${region.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      key,
      id: region.id,
      kind: "region",
      type: region.type,
      name: region.name,
      x: nearest.x,
      y: nearest.y,
      tileX: nearest.tileX,
      tileY: nearest.tileY,
    });
  }
  return targets;
}

/** Nearest unvisited, non-excluded target (ties break by key for determinism). */
export function pickNextTownTarget(
  targets: readonly TownTarget[],
  position: TownPosition,
  completedKeys: ReadonlySet<string>,
  excludedKeys?: ReadonlySet<string>,
): TownTarget | null {
  let best: TownTarget | null = null;
  let bestDistance = Infinity;
  for (const target of targets) {
    if (completedKeys.has(target.key)) continue;
    if (excludedKeys !== undefined && excludedKeys.has(target.key)) continue;
    const distance = Math.hypot(target.x - position.x, target.y - position.y);
    if (
      best === null ||
      distance < bestDistance - 1e-9 ||
      (Math.abs(distance - bestDistance) <= 1e-9 && target.key < best.key)
    ) {
      best = target;
      bestDistance = distance;
    }
  }
  return best;
}

export function formatTownChatMessage(text: string): string | null {
  const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > CHAT_MAX_LENGTH ? cleaned.slice(0, CHAT_MAX_LENGTH).trim() : cleaned;
}

function safeChatToken(raw: string | null | undefined, fallback: string, maxLength: number): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trim() : cleaned;
}

export interface TownChatContext {
  placeName?: string | null;
  regionName?: string | null;
  residents?: number;
  animals?: number;
}

export function makeTownChatLine(
  label: string,
  index: number,
  context: TownChatContext = {},
): string {
  const safeLabel = safeChatToken(label, "town-bot", CHAT_LABEL_MAX_LENGTH);
  const place = safeChatToken(
    context.placeName ?? context.regionName ?? null,
    "the town",
    28,
  );
  const residents = Math.max(0, Math.floor(context.residents ?? 0));
  const animals = Math.max(0, Math.floor(context.animals ?? 0));
  const variant = Math.abs(Math.floor(index)) % 4;
  let text: string;
  switch (variant) {
    case 0:
      text = `[${safeLabel}] 大家好，我是小镇访客，正在${place}附近散步。`;
      break;
    case 1:
      text = `[${safeLabel}] Hello from ${place}! Just a visitor bot exploring town.`;
      break;
    case 2:
      text = `[${safeLabel}] 已见到 ${residents} 位居民和 ${animals} 只动物，小镇真热闹。`;
      break;
    default:
      text = `[${safeLabel}] Around ${place}: ${residents} residents and ${animals} animals spotted so far.`;
      break;
  }
  return formatTownChatMessage(text) ?? `[${safeLabel}] hello`;
}

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envString(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function defaultParticipantKey(): string {
  return `town-bot-${randomBytes(4).toString("hex")}`;
}

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function addSetMap(map: Map<string, Set<number>>, key: string, id: number): void {
  let set = map.get(key);
  if (set === undefined) {
    set = new Set<number>();
    map.set(key, set);
  }
  set.add(id);
}

function setMapCounts(map: ReadonlyMap<string, ReadonlySet<number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of [...map.keys()].sort()) {
    result[key] = map.get(key)?.size ?? 0;
  }
  return result;
}

function sortedStrings(set: ReadonlySet<string>): string[] {
  return [...set].sort();
}

// ---------------------------------------------------------------------------
// Clock abstraction
// ---------------------------------------------------------------------------

export interface TownAutopilotTimerHandle {
  cancel(): void;
}

export interface TownAutopilotClock {
  now(): number;
  setInterval(callback: () => void, ms: number): TownAutopilotTimerHandle;
  setTimeout(callback: () => void, ms: number): TownAutopilotTimerHandle;
}

const REAL_CLOCK: TownAutopilotClock = {
  now: () => Date.now(),
  setInterval: (callback, ms) => {
    const timer = setInterval(callback, ms);
    if (typeof timer.unref === "function") timer.unref();
    return { cancel: () => clearInterval(timer) };
  },
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    if (typeof timer.unref === "function") timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
};

// ---------------------------------------------------------------------------
// Handle / runner
// ---------------------------------------------------------------------------

export type TownAutopilotStopReason =
  | "duration"
  | "signal"
  | "disconnect"
  | "reject"
  | "connect_failed"
  | "connect_timeout";

export interface TownAutopilotReadyResult {
  joined: boolean;
  rejected?: string;
  error?: { code: string; message: string };
}

export interface TownAutopilotOptions {
  url: string;
  worldId?: string;
  participantKey?: string;
  token?: string;
  /** Total run duration in ms; 0 = until signal/close (default 30000). */
  durationMs?: number;
  /** Decision interval in ms (default 200). */
  intervalMs?: number;
  /** Wait for welcome/reject before giving up (default 5000). */
  connectTimeoutMs?: number;
  quiet?: boolean;
  log?: (line: string) => void;
  WebSocket?: WebSocketCtor;
  signal?: AbortSignal;
  clock?: TownAutopilotClock;
}

export interface TownAutopilotSummary {
  joined: boolean;
  participantKey: string;
  worldId: string | null;
  url: string;
  sessionId: string | null;
  entityId: number | null;
  stopReason: TownAutopilotStopReason | null;
  exitCode: 0 | 1;
  durationMs: number;
  decisions: number;
  tick: number;
  tickRate: number | null;
  game: string | null;
  contentReceived: boolean;
  mapsReceived: string[];
  commandsSent: number;
  commandsOk: number;
  commandsErrors: number;
  commandsPending: number;
  commandsByName: Record<string, number>;
  actions: {
    move: number;
    say: number;
    explore: number;
    wait: number;
  };
  chatsSent: number;
  lastChat: string | null;
  distanceMoved: number;
  positionsSampled: number;
  placesVisited: string[];
  buildingsVisited: string[];
  poisVisited: string[];
  regionsVisited: string[];
  targetsSkipped: number;
  residentsObserved: number;
  animalsObserved: number;
  residentsByRole: Record<string, number>;
  animalsBySpecies: Record<string, number>;
  eventsSeen: number;
  eventsByName: Record<string, number>;
  chatMessagesSeen: number;
  lastCommandError: string | null;
  lastReject: string | null;
  lastError: { code: string; message: string } | null;
  final: {
    space: string | null;
    position: { x: number; y: number } | null;
    tile: { x: number; y: number; code: number | null; name: string | null; walkable: boolean | null } | null;
    region: { id: string; name: string } | null;
    target: string | null;
  };
}

export interface TownAutopilotHandle {
  readonly client: WorldClient;
  readonly ready: Promise<TownAutopilotReadyResult>;
  readonly closed: Promise<void>;
  readonly decisions: number;
  /** Perform one decision step immediately (manual driving for tests). */
  step(): void;
  getSummary(): TownAutopilotSummary;
  /** Close the socket cleanly; idempotent. */
  close(reason?: TownAutopilotStopReason): Promise<void>;
}

export function townAutopilotExitCode(
  summary: Pick<TownAutopilotSummary, "joined" | "stopReason">,
): 0 | 1 {
  if (!summary.joined) return 1;
  if (summary.stopReason === null || summary.stopReason === "duration" || summary.stopReason === "signal") {
    return 0;
  }
  return 1;
}

export function createTownAutopilot(options: TownAutopilotOptions): TownAutopilotHandle {
  if (
    options === null ||
    typeof options !== "object" ||
    typeof options.url !== "string" ||
    options.url.length === 0
  ) {
    throw new Error("createTownAutopilot: options.url must be a non-empty string");
  }
  const clock = options.clock ?? REAL_CLOCK;
  const worldId =
    options.worldId !== undefined && options.worldId.length > 0 ? options.worldId : undefined;
  const effectiveUrl = worldId !== undefined ? worldUrl(options.url, worldId) : options.url;
  const participantKey =
    options.participantKey !== undefined && options.participantKey.length > 0
      ? options.participantKey
      : defaultParticipantKey();
  const token = options.token;
  const quiet = options.quiet === true;
  const decisionIntervalMs = normalizePositiveInt(
    options.intervalMs,
    DEFAULT_INTERVAL_MS,
    MIN_INTERVAL_MS,
    MAX_INTERVAL_MS,
  );
  const connectTimeoutMs = normalizePositiveInt(
    options.connectTimeoutMs,
    DEFAULT_CONNECT_TIMEOUT_MS,
    1,
    MAX_CONNECT_TIMEOUT_MS,
  );
  const logSink: (line: string) => void =
    options.log ??
    ((line: string) => {
      try {
        process.stderr.write(line + "\n");
      } catch {
        // Ignore broken stderr.
      }
    });
  const redact = (text: string): string =>
    typeof token === "string" && token.length > 0 ? text.split(token).join("[redacted]") : text;
  const safeLog = (line: string): void => {
    if (quiet) return;
    try {
      logSink(redact(line));
    } catch {
      // A broken diagnostic logger must never crash the bot.
    }
  };

  const wsCtor = options.WebSocket ?? (WebSocket as unknown as WebSocketCtor);
  const client = new WorldClient({
    url: effectiveUrl,
    participantKey,
    ...(token !== undefined ? { token } : {}),
    WebSocket: wsCtor,
  });

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  let joinedEver = false;
  let welcome: WelcomeMessage | null = null;
  let lastReject: string | null = null;
  let lastError: { code: string; message: string } | null = null;
  let stopReason: TownAutopilotStopReason | null = null;
  let closing = false;
  let finalized = false;
  let socketClosed = false;
  let closePromise: Promise<void> | null = null;
  let readySettled = false;
  let resolveReady!: (value: TownAutopilotReadyResult) => void;
  const ready = new Promise<TownAutopilotReadyResult>((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  const closeWaiters: Array<() => void> = [];
  let connectTimer: TownAutopilotTimerHandle | null = null;
  const startedAt = clock.now();

  let mapModel: TownMapModel | null = null;
  const mapsReceived = new Set<string>();
  let contentModel: TownContentModel | null = null;
  let contentReceived = false;
  let gameId: string | null = null;
  let targets: TownTarget[] = [];
  let currentTarget: TownTarget | null = null;
  const completedTargetKeys = new Set<string>();
  const excludedTargetKeys = new Set<string>();
  const visitedPlaces = new Set<string>();
  const visitedBuildings = new Set<string>();
  const visitedPois = new Set<string>();
  const visitedRegions = new Set<string>();
  const residentIds = new Set<number>();
  const animalIds = new Set<number>();
  const residentsByRole = new Map<string, Set<number>>();
  const animalsBySpecies = new Map<string, Set<number>>();
  let distanceMoved = 0;
  let positionsSampled = 0;
  let lastSample: { x: number; y: number; space: string } | null = null;
  let eventsSeen = 0;
  let chatMessagesSeen = 0;
  let targetsSkipped = 0;
  const eventsByName: Record<string, number> = {};

  interface PendingCommand {
    name: string;
  }
  const pendingCommands = new Map<string, PendingCommand>();

  const counters = {
    decisions: 0,
    commandsSent: 0,
    commandsOk: 0,
    commandsErrors: 0,
    chatsSent: 0,
    sendFailures: 0,
  };
  const commandsByName: Record<string, number> = {};
  const actions: { move: number; say: number; explore: number; wait: number } = {
    move: 0,
    say: 0,
    explore: 0,
    wait: 0,
  };
  let lastCommandError: string | null = null;
  let lastChat: string | null = null;
  let lastChatAt = -Infinity;
  let chatIndex = 0;
  let lastMove = { dx: 0, dy: 0 };
  let lastMoveSentAt = -Infinity;

  function setStopReason(reason: TownAutopilotStopReason): void {
    if (stopReason === null) stopReason = reason;
  }

  function settleReady(value: TownAutopilotReadyResult): void {
    if (readySettled) return;
    readySettled = true;
    if (connectTimer !== null) {
      connectTimer.cancel();
      connectTimer = null;
    }
    resolveReady(value);
  }

  function finalizeClosed(): void {
    if (finalized) return;
    finalized = true;
    if (connectTimer !== null) {
      connectTimer.cancel();
      connectTimer = null;
    }
    for (const waiter of closeWaiters.splice(0)) {
      try {
        waiter();
      } catch {
        // Ignore waiter errors.
      }
    }
    resolveClosed();
  }

  // -------------------------------------------------------------------------
  // Client event handling
  // -------------------------------------------------------------------------

  function recordEvent(event: WireEvent): void {
    eventsSeen += 1;
    eventsByName[event.name] = (eventsByName[event.name] ?? 0) + 1;
    if (event.name === "chat") chatMessagesSeen += 1;
    if (event.name === "map") {
      const parsed = parseTownMapPayload(event.payload);
      if (parsed === null) return;
      mapModel = parsed;
      mapsReceived.add(parsed.space);
      if (parsed.game !== null) gameId = parsed.game;
      targets = buildTownTargets(parsed);
      if (currentTarget !== null && !targets.some((target) => target.key === currentTarget?.key)) {
        currentTarget = null;
      }
      safeLog(
        `map received (${parsed.space}: ${parsed.width}x${parsed.height}, ${parsed.places.length} places, ${parsed.regions.length} regions)`,
      );
      return;
    }
    if (event.name === "content") {
      const parsed = parseTownContentPayload(event.payload);
      if (parsed === null) return;
      contentModel = parsed;
      contentReceived = true;
      if (parsed.game !== null) gameId = parsed.game;
      safeLog(`content received (${Object.keys(parsed.placeNames).length} places, ${parsed.roleIds.length} roles)`);
    }
  }

  function handleStateEvents(message: StateMessage): void {
    const events = message.events;
    if (!Array.isArray(events)) return;
    for (const raw of events) {
      if (typeof raw !== "object" || raw === null) continue;
      const event = raw as WireEvent;
      if (typeof event.name !== "string") continue;
      recordEvent(event);
    }
  }

  client.on("welcome", (message: WelcomeMessage) => {
    joinedEver = true;
    welcome = message;
    lastReject = null;
    safeLog(
      `joined world as ${message.participantKey} (session ${message.sessionId}, entity ${
        message.entityId === null ? "none" : String(message.entityId)
      })`,
    );
    settleReady({ joined: true });
  });

  client.on("reject", (message: RejectMessage) => {
    lastReject = message.reason;
    setStopReason("reject");
    safeLog(`join rejected: ${message.reason}`);
    settleReady({ joined: false, rejected: message.reason });
  });

  client.on("state", (message: StateMessage) => {
    handleStateEvents(message);
  });

  client.on("commandResult", (message: CommandResultMessage) => {
    const pending = pendingCommands.get(message.requestId);
    if (pending === undefined) return;
    pendingCommands.delete(message.requestId);
    if (message.ok) {
      counters.commandsOk += 1;
      return;
    }
    counters.commandsErrors += 1;
    lastCommandError = redact(
      `${message.name}${message.error !== undefined ? `: ${message.error}` : ": error"}`,
    );
    safeLog(`command ${message.name} failed: ${message.error ?? "error"}`);
  });

  client.on("error", (message: ErrorMessage) => {
    lastError = { code: message.code, message: redact(message.message) };
    safeLog(`server error ${message.code}: ${message.message}`);
  });

  client.on("clientError", (error: Error) => {
    lastError = { code: "client_error", message: redact(error.message) };
    safeLog(`connection error: ${error.message}`);
  });

  client.on("close", (event: { code: number; reason: string }) => {
    socketClosed = true;
    if (stopReason === null) {
      setStopReason(lastReject !== null ? "reject" : joinedEver ? "disconnect" : "connect_failed");
    }
    if (!readySettled) {
      settleReady({
        joined: false,
        ...(lastReject !== null ? { rejected: lastReject } : {}),
        ...(lastError !== null ? { error: lastError } : {}),
      });
    }
    safeLog(
      `connection closed (code ${event.code}${event.reason.length > 0 ? `: ${event.reason}` : ""})`,
    );
    finalizeClosed();
  });

  // -------------------------------------------------------------------------
  // Observation and decisions
  // -------------------------------------------------------------------------

  function observeEntities(): void {
    for (const entity of client.entities.values()) {
      const components = isPlainRecord(entity.components) ? entity.components : {};
      if (entity.kind === "resident" || isPlainRecord(components.ResidentInfo)) {
        residentIds.add(entity.id);
        const info = isPlainRecord(components.ResidentInfo) ? components.ResidentInfo : null;
        const role =
          info !== null && typeof info.role === "string" && info.role.length > 0
            ? info.role
            : "resident";
        addSetMap(residentsByRole, role, entity.id);
      } else if (isPlainRecord(components.AnimalInfo) || TOWN_ANIMAL_KINDS.has(entity.kind)) {
        animalIds.add(entity.id);
        const info = isPlainRecord(components.AnimalInfo) ? components.AnimalInfo : null;
        const species =
          info !== null && typeof info.species === "string" && info.species.length > 0
            ? info.species
            : typeof entity.kind === "string" && entity.kind.length > 0
              ? entity.kind
              : "animal";
        addSetMap(animalsBySpecies, species, entity.id);
      }
    }
  }

  function markPlaceVisited(placeId: string, kind: "building" | "poi"): void {
    visitedPlaces.add(placeId);
    if (kind === "building") visitedBuildings.add(placeId);
    else visitedPois.add(placeId);
    completedTargetKeys.add(`place:${placeId}`);
  }

  function markTargetCompleted(target: TownTarget): void {
    if (target.kind === "region") {
      visitedRegions.add(target.id);
    } else {
      markPlaceVisited(target.id, target.kind);
    }
    completedTargetKeys.add(target.key);
  }

  function updatePositionStats(transform: WireTransform): void {
    positionsSampled += 1;
    if (lastSample !== null && lastSample.space === transform.space) {
      distanceMoved += Math.hypot(transform.x - lastSample.x, transform.y - lastSample.y);
    }
    lastSample = { x: transform.x, y: transform.y, space: transform.space };
    if (mapModel === null || transform.space !== mapModel.space) return;
    const region = regionAt(mapModel, transform.x, transform.y);
    if (region !== null) {
      visitedRegions.add(region.id);
      completedTargetKeys.add(`region:${region.id}`);
    }
    for (const place of mapModel.places) {
      const distance = Math.hypot(place.x - transform.x, place.y - transform.y);
      if (distance <= PLACE_VISIT_RADIUS) {
        markPlaceVisited(place.id, place.kind);
      }
    }
    if (currentTarget !== null) {
      const distance = Math.hypot(
        currentTarget.x - transform.x,
        currentTarget.y - transform.y,
      );
      if (distance <= ARRIVAL_RADIUS) {
        markTargetCompleted(currentTarget);
        currentTarget = null;
      }
    }
  }

  function nearestPlaceName(position: TownPosition, maxDistance: number): string | null {
    if (mapModel === null) return null;
    let bestName: string | null = null;
    let bestDistance = maxDistance;
    for (const place of mapModel.places) {
      const distance = Math.hypot(place.x - position.x, place.y - position.y);
      if (distance <= bestDistance) {
        bestDistance = distance;
        bestName = place.name;
      }
    }
    return bestName;
  }

  // -------------------------------------------------------------------------
  // Command sending
  // -------------------------------------------------------------------------

  function sendGameCommand(name: string, payload: unknown, actionKey?: keyof typeof actions): boolean {
    if (finalized || closing || !client.isOpen || !client.joined) return false;
    if (pendingCommands.size >= MAX_PENDING_COMMANDS) return false;
    let requestId: string;
    try {
      requestId = client.sendCommand(name, payload);
    } catch (error) {
      counters.sendFailures += 1;
      lastError = { code: "send_failed", message: redact(describeError(error)) };
      safeLog(`failed to send ${name}: ${describeError(error)}`);
      return false;
    }
    pendingCommands.set(requestId, { name });
    counters.commandsSent += 1;
    commandsByName[name] = (commandsByName[name] ?? 0) + 1;
    if (actionKey !== undefined) actions[actionKey] += 1;
    return true;
  }

  function sendMove(dx: number, dy: number, now: number, reason?: string): void {
    let length = Math.hypot(dx, dy);
    if (!Number.isFinite(length) || length <= 1e-6) return;
    let mx = dx;
    let my = dy;
    if (length > 1) {
      mx = dx / length;
      my = dy / length;
      length = 1;
    }
    if (
      Math.abs(mx - lastMove.dx) <= MOVE_DIRECTION_EPSILON &&
      Math.abs(my - lastMove.dy) <= MOVE_DIRECTION_EPSILON &&
      now - lastMoveSentAt < MOVE_REFRESH_MS
    ) {
      return;
    }
    if (sendGameCommand("move", { dx: mx, dy: my }, "move")) {
      lastMove = { dx: mx, dy: my };
      lastMoveSentAt = now;
      safeLog(
        `move (${mx.toFixed(2)}, ${my.toFixed(2)})${reason !== undefined ? ` toward ${reason}` : ""}`,
      );
    }
  }

  /**
   * Scale the unit steering direction so one decision interval of movement
   * lands near the next waypoint instead of overshooting it (the visitor keeps
   * its last intent between decisions; magnitude <= 1 scales server speed).
   */
  function steerMagnitude(from: WireTransform, stepInfo: TownStep, target: TownTarget): number {
    const waypoint = stepInfo.waypoint ?? { x: target.x, y: target.y };
    const distance = Math.hypot(waypoint.x - from.x, waypoint.y - from.y);
    const tickRate =
      client.tickRate !== null && Number.isFinite(client.tickRate) && client.tickRate > 0
        ? client.tickRate
        : 20;
    const ticksPerDecision = Math.max(1, (decisionIntervalMs / 1000) * tickRate);
    const maxTravel = TOWN_VISITOR_STEP * ticksPerDecision;
    if (maxTravel <= 0 || distance >= maxTravel) return 1;
    return Math.min(1, Math.max(MIN_STEER_MAGNITUDE, distance / maxTravel));
  }

  function stopMoving(now: number): void {
    if (lastMove.dx === 0 && lastMove.dy === 0) return;
    if (sendGameCommand("move", { dx: 0, dy: 0 })) {
      lastMove = { dx: 0, dy: 0 };
      lastMoveSentAt = now;
      safeLog("stop moving");
    }
  }

  function maybeSendChat(now: number, transform: WireTransform | null): boolean {
    if (now - startedAt < CHAT_FIRST_DELAY_MS) return false;
    if (now - lastChatAt < CHAT_INTERVAL_MS) return false;
    const region =
      mapModel !== null && transform !== null ? regionAt(mapModel, transform.x, transform.y) : null;
    const placeName =
      transform !== null ? nearestPlaceName(transform, 3) : null;
    const text = makeTownChatLine(participantKey, chatIndex, {
      placeName,
      regionName: region?.name ?? null,
      residents: residentIds.size,
      animals: animalIds.size,
    });
    const sent = sendGameCommand("say", { text }, "say");
    if (!sent) return false;
    counters.chatsSent += 1;
    chatIndex += 1;
    lastChatAt = now;
    lastChat = text;
    safeLog(`say: ${text}`);
    return true;
  }

  function step(): void {
    if (finalized || closing || !client.isOpen || !client.joined) return;
    const selfId = client.entityId;
    if (selfId === null) return;
    const self = client.entities.get(selfId);
    if (self === undefined) return;
    const now = clock.now();
    counters.decisions += 1;

    observeEntities();
    const transform = readTransform(self.transform);
    if (transform !== null) updatePositionStats(transform);

    if (maybeSendChat(now, transform)) return;

    if (mapModel === null || transform === null || transform.space !== mapModel.space) {
      actions.wait += 1;
      return;
    }

    // Clear a completed/arrived current target before picking the next one.
    if (currentTarget !== null) {
      const distance = Math.hypot(
        currentTarget.x - transform.x,
        currentTarget.y - transform.y,
      );
      if (completedTargetKeys.has(currentTarget.key)) {
        currentTarget = null;
      } else if (distance <= ARRIVAL_RADIUS) {
        markTargetCompleted(currentTarget);
        currentTarget = null;
      }
    }

    let target = currentTarget;
    let stepInfo: TownStep | null = null;
    if (target === null) {
      for (let attempt = 0; attempt < MAX_TARGET_RETRIES; attempt += 1) {
        const next = pickNextTownTarget(
          targets,
          transform,
          completedTargetKeys,
          excludedTargetKeys,
        );
        if (next === null) break;
        const distance = Math.hypot(next.x - transform.x, next.y - transform.y);
        if (distance <= ARRIVAL_RADIUS) {
          markTargetCompleted(next);
          continue;
        }
        const candidate = nextTownStepToward(mapModel, transform, next, {
          stopDistance: STOP_DISTANCE,
        });
        if (!candidate.reachable) {
          excludedTargetKeys.add(next.key);
          targetsSkipped += 1;
          safeLog(`target unreachable: ${next.kind} ${next.id}`);
          continue;
        }
        target = next;
        currentTarget = next;
        stepInfo = candidate;
        actions.explore += 1;
        safeLog(`target ${next.kind} ${next.name} (${next.id}) at (${next.x.toFixed(1)}, ${next.y.toFixed(1)})`);
        break;
      }
    }
    if (target === null) {
      stopMoving(now);
      actions.wait += 1;
      return;
    }
    if (stepInfo === null) {
      stepInfo = nextTownStepToward(mapModel, transform, target, {
        stopDistance: STOP_DISTANCE,
      });
      if (!stepInfo.reachable) {
        excludedTargetKeys.add(target.key);
        targetsSkipped += 1;
        currentTarget = null;
        stopMoving(now);
        return;
      }
    }
    if (stepInfo.arrived) {
      markTargetCompleted(target);
      currentTarget = null;
      stopMoving(now);
      return;
    }
    const magnitude = steerMagnitude(transform, stepInfo, target);
    sendMove(
      stepInfo.dx * magnitude,
      stepInfo.dy * magnitude,
      now,
      `${target.kind}:${target.id}`,
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  function close(reason?: TownAutopilotStopReason): Promise<void> {
    if (reason !== undefined) setStopReason(reason);
    closing = true;
    if (!readySettled) {
      settleReady({
        joined: false,
        ...(lastReject !== null ? { rejected: lastReject } : {}),
        ...(lastError !== null ? { error: lastError } : {}),
      });
    }
    if (closePromise !== null) return closePromise;
    closePromise = new Promise<void>((resolveClose) => {
      if (socketClosed || finalized) {
        finalizeClosed();
        resolveClose();
        return;
      }
      let settled = false;
      let fallbackTimer: TownAutopilotTimerHandle | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          fallbackTimer.cancel();
          fallbackTimer = null;
        }
        finalizeClosed();
        resolveClose();
      };
      closeWaiters.push(done);
      fallbackTimer = clock.setTimeout(() => {
        finalizeClosed();
      }, CLOSE_WAIT_MS);
      try {
        client.close(1000, "town-autopilot done");
      } catch (error) {
        lastError = { code: "close_failed", message: redact(describeError(error)) };
        safeLog(`failed to close connection: ${describeError(error)}`);
        finalizeClosed();
      }
    });
    return closePromise;
  }

  if (!readySettled) {
    connectTimer = clock.setTimeout(() => {
      if (readySettled) return;
      lastError = {
        code: "connect_timeout",
        message: `no welcome or reject within ${connectTimeoutMs}ms`,
      };
      setStopReason("connect_timeout");
      safeLog(`connect timeout after ${connectTimeoutMs}ms`);
      void close("connect_timeout");
    }, connectTimeoutMs);
  }

  try {
    client.connect();
  } catch (error) {
    lastError = { code: "connect_failed", message: redact(describeError(error)) };
    setStopReason("connect_failed");
    safeLog(`connect failed: ${describeError(error)}`);
    socketClosed = true;
    settleReady({ joined: false, error: lastError });
    finalizeClosed();
  }

  function getSummary(): TownAutopilotSummary {
    observeEntities();
    const selfId = client.entityId;
    const self = selfId !== null ? client.entities.get(selfId) ?? null : null;
    const transform = self !== null ? readTransform(self.transform) : null;
    let tile: TownAutopilotSummary["final"]["tile"] = null;
    let region: TownAutopilotSummary["final"]["region"] = null;
    if (transform !== null && mapModel !== null && transform.space === mapModel.space) {
      const tx = Math.floor(transform.x);
      const ty = Math.floor(transform.y);
      const inBounds = tx >= 0 && ty >= 0 && tx < mapModel.width && ty < mapModel.height;
      const code = inBounds ? mapModel.tiles[ty * mapModel.width + tx] ?? null : null;
      tile = {
        x: tx,
        y: ty,
        code,
        name: code !== null ? mapModel.tileNames[String(code)] ?? null : null,
        walkable: code !== null ? isWalkableTileCode(code, mapModel.legend) : null,
      };
      const foundRegion = regionAt(mapModel, transform.x, transform.y);
      if (foundRegion !== null) region = { id: foundRegion.id, name: foundRegion.name };
    }
    const summary: TownAutopilotSummary = {
      joined: joinedEver,
      participantKey: welcome?.participantKey ?? participantKey,
      worldId: worldId ?? null,
      url: effectiveUrl,
      sessionId: client.sessionId ?? welcome?.sessionId ?? null,
      entityId: selfId ?? welcome?.entityId ?? null,
      stopReason,
      exitCode: 0,
      durationMs: Math.max(0, clock.now() - startedAt),
      decisions: counters.decisions,
      tick: client.tick,
      tickRate: client.tickRate,
      game: gameId ?? contentModel?.game ?? mapModel?.game ?? null,
      contentReceived,
      mapsReceived: sortedStrings(mapsReceived),
      commandsSent: counters.commandsSent,
      commandsOk: counters.commandsOk,
      commandsErrors: counters.commandsErrors,
      commandsPending: pendingCommands.size,
      commandsByName: { ...commandsByName },
      actions: { ...actions },
      chatsSent: counters.chatsSent,
      lastChat,
      distanceMoved: Math.round(distanceMoved * 1000) / 1000,
      positionsSampled,
      placesVisited: sortedStrings(visitedPlaces),
      buildingsVisited: sortedStrings(visitedBuildings),
      poisVisited: sortedStrings(visitedPois),
      regionsVisited: sortedStrings(visitedRegions),
      targetsSkipped,
      residentsObserved: residentIds.size,
      animalsObserved: animalIds.size,
      residentsByRole: setMapCounts(residentsByRole),
      animalsBySpecies: setMapCounts(animalsBySpecies),
      eventsSeen,
      eventsByName: { ...eventsByName },
      chatMessagesSeen,
      lastCommandError,
      lastReject,
      lastError: lastError !== null ? { ...lastError } : null,
      final: {
        space: transform?.space ?? null,
        position: transform !== null ? { x: transform.x, y: transform.y } : null,
        tile,
        region,
        target: currentTarget !== null ? `${currentTarget.kind}:${currentTarget.id}` : null,
      },
    };
    summary.exitCode = townAutopilotExitCode(summary);
    return summary;
  }

  return {
    client,
    ready,
    closed,
    get decisions(): number {
      return counters.decisions;
    },
    step,
    getSummary,
    close,
  };
}

/**
 * Connect, run the decision loop on the configured interval, and stop on
 * duration, signal, reject or disconnect.
 */
export async function runTownAutopilot(
  options: TownAutopilotOptions,
): Promise<TownAutopilotSummary> {
  const clock = options.clock ?? REAL_CLOCK;
  const intervalMs = normalizePositiveInt(
    options.intervalMs,
    DEFAULT_INTERVAL_MS,
    MIN_INTERVAL_MS,
    MAX_INTERVAL_MS,
  );
  const durationMs =
    options.durationMs === undefined
      ? DEFAULT_DURATION_MS
      : typeof options.durationMs === "number" &&
          Number.isFinite(options.durationMs) &&
          options.durationMs > 0
        ? Math.floor(options.durationMs)
        : 0;

  const handle = createTownAutopilot(options);
  let intervalTimer: TownAutopilotTimerHandle | null = null;
  let durationTimer: TownAutopilotTimerHandle | null = null;
  const onAbort = (): void => {
    void handle.close("signal");
  };
  const cleanup = (): void => {
    if (intervalTimer !== null) {
      intervalTimer.cancel();
      intervalTimer = null;
    }
    if (durationTimer !== null) {
      durationTimer.cancel();
      durationTimer = null;
    }
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onAbort);
    }
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const readyResult = await handle.ready;
  if (!readyResult.joined) {
    await handle.close(readyResult.rejected !== undefined ? "reject" : "connect_failed");
    cleanup();
    return handle.getSummary();
  }

  intervalTimer = clock.setInterval(() => {
    handle.step();
  }, intervalMs);
  if (durationMs > 0) {
    durationTimer = clock.setTimeout(() => {
      void handle.close("duration");
    }, durationMs);
  }

  await handle.closed;
  cleanup();
  return handle.getSummary();
}

// ---------------------------------------------------------------------------
// CLI argument parsing / formatting
// ---------------------------------------------------------------------------

export interface TownAutopilotCliOptions {
  help: boolean;
  url: string;
  worldId?: string;
  participantKey: string;
  token?: string;
  durationSec: number;
  durationMs: number;
  intervalMs: number;
  json: boolean;
  quiet: boolean;
}

export type ParseTownAutopilotArgsResult =
  | { ok: true; value: TownAutopilotCliOptions }
  | { ok: false; error: string };

const USAGE = `Usage: pnpm agent:town [options]
       tsx scripts/town-autopilot.ts [options]

Autonomous town visitor bot. Connects to a running town world over WebSocket via
the generated TS SDK, steers around non-walkable tiles, visits places/POIs and
regions, says short bilingual chat lines and prints a final summary.

Options:
  --url <ws-url>            World WebSocket URL (env WORLD_URL, default ${DEFAULT_WORLD_URL})
  --world-id <id>           Multi-world id; connects to <url>/worlds/<id> (env WORLD_ID)
  --participant-key <key>   Participant key (env PARTICIPANT_KEY, default town-bot-<random>)
  --token <token>           Optional hello token (env WORLD_TOKEN or AUTH_TOKEN; never logged)
  --duration <seconds>      Run duration in seconds (${MIN_DURATION_SEC}..${MAX_DURATION_SEC}, default ${DEFAULT_DURATION_SEC})
  --interval-ms <ms>        Decision interval in milliseconds (${MIN_INTERVAL_MS}..${MAX_INTERVAL_MS}, default ${DEFAULT_INTERVAL_MS})
  --json                    Print the final summary as JSON on stdout
  --quiet                   Suppress progress/action logs (summary still printed)
  -h, --help                Show this help and exit

Exit codes: 0 = joined and ended by duration/signal; 1 = connect failure,
timeout, reject or unexpected disconnect; 2 = invalid arguments.`;

export function formatTownAutopilotUsage(): string {
  return USAGE;
}

const VALUE_FLAGS = new Set([
  "--url",
  "--world-id",
  "--participant-key",
  "--token",
  "--duration",
  "--interval-ms",
]);

function makeHelpConfig(): TownAutopilotCliOptions {
  return {
    help: true,
    url: DEFAULT_WORLD_URL,
    participantKey: defaultParticipantKey(),
    durationSec: DEFAULT_DURATION_SEC,
    durationMs: DEFAULT_DURATION_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
    json: false,
    quiet: false,
  };
}

function validateWsUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "--url must be a valid ws:// or wss:// URL";
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return "--url must use ws:// or wss://";
  }
  return null;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function parseTownAutopilotArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParseTownAutopilotArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { ok: true, value: makeHelpConfig() };
  }

  const flags: Record<string, string> = {};
  let json = false;
  let quiet = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === "--json" || argument === "--quiet") {
      if (argument === "--json") json = true;
      else quiet = true;
      continue;
    }
    if (!argument.startsWith("-")) {
      return { ok: false, error: `unexpected argument: ${argument}` };
    }
    let flag = argument;
    let inlineValue: string | undefined;
    const equalsIndex = argument.indexOf("=");
    if (equalsIndex > 0) {
      flag = argument.slice(0, equalsIndex);
      inlineValue = argument.slice(equalsIndex + 1);
    }
    if (flag === "--json" || flag === "--quiet") {
      return { ok: false, error: `${flag} does not take a value` };
    }
    if (!VALUE_FLAGS.has(flag)) {
      return { ok: false, error: `unknown argument: ${flag}` };
    }
    let value: string | undefined = inlineValue;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined) {
        return { ok: false, error: `missing value for ${flag}` };
      }
      index += 1;
      value = next;
    }
    flags[flag] = value;
  }

  const urlFlag = flags["--url"];
  if (urlFlag !== undefined && urlFlag.length === 0) {
    return { ok: false, error: "--url must not be empty" };
  }
  const url = urlFlag ?? envString(env, "WORLD_URL") ?? DEFAULT_WORLD_URL;
  const urlError = validateWsUrl(url);
  if (urlError !== null) return { ok: false, error: urlError };

  const worldIdFlag = flags["--world-id"];
  if (worldIdFlag !== undefined && worldIdFlag.length === 0) {
    return { ok: false, error: "--world-id must not be empty" };
  }
  const worldId = worldIdFlag ?? envString(env, "WORLD_ID");
  if (worldId !== undefined) {
    if (worldId.length > 128 || hasControlChars(worldId)) {
      return { ok: false, error: "--world-id must be 1..128 characters without control characters" };
    }
  }

  const participantKeyFlag = flags["--participant-key"];
  if (participantKeyFlag !== undefined && participantKeyFlag.length === 0) {
    return { ok: false, error: "--participant-key must not be empty" };
  }
  const rawParticipantKey = participantKeyFlag ?? envString(env, "PARTICIPANT_KEY");
  const participantKey =
    rawParticipantKey !== undefined && rawParticipantKey.length > 0
      ? rawParticipantKey
      : defaultParticipantKey();
  if (
    participantKey.length < PARTICIPANT_KEY_MIN ||
    participantKey.length > PARTICIPANT_KEY_MAX ||
    hasControlChars(participantKey)
  ) {
    return {
      ok: false,
      error: `--participant-key must be ${PARTICIPANT_KEY_MIN}..${PARTICIPANT_KEY_MAX} characters without control characters`,
    };
  }

  const tokenFlag = flags["--token"];
  if (tokenFlag !== undefined && tokenFlag.length === 0) {
    return { ok: false, error: "--token must not be empty" };
  }
  const envToken = envString(env, "WORLD_TOKEN") ?? envString(env, "AUTH_TOKEN");
  const token = tokenFlag ?? envToken;
  if (token !== undefined) {
    if (token.length < TOKEN_MIN) {
      return { ok: false, error: "--token must not be empty" };
    }
    if (token.length > TOKEN_MAX) {
      return { ok: false, error: `token must be at most ${TOKEN_MAX} characters` };
    }
    if (hasControlChars(token)) {
      return { ok: false, error: "token must not contain control characters" };
    }
  }

  let durationSec = DEFAULT_DURATION_SEC;
  const rawDuration = flags["--duration"];
  if (rawDuration !== undefined) {
    const trimmed = rawDuration.trim();
    const value = Number(trimmed);
    if (
      trimmed.length === 0 ||
      !Number.isFinite(value) ||
      value < MIN_DURATION_SEC ||
      value > MAX_DURATION_SEC
    ) {
      return {
        ok: false,
        error: `--duration must be a number in [${MIN_DURATION_SEC}, ${MAX_DURATION_SEC}] (seconds), got ${JSON.stringify(rawDuration)}`,
      };
    }
    durationSec = value;
  }
  const durationMs = Math.max(1, Math.round(durationSec * 1000));

  let intervalMs = DEFAULT_INTERVAL_MS;
  const rawInterval = flags["--interval-ms"];
  if (rawInterval !== undefined) {
    const trimmed = rawInterval.trim();
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        error: `--interval-ms must be an integer in [${MIN_INTERVAL_MS}, ${MAX_INTERVAL_MS}], got ${JSON.stringify(rawInterval)}`,
      };
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < MIN_INTERVAL_MS || value > MAX_INTERVAL_MS) {
      return {
        ok: false,
        error: `--interval-ms must be an integer in [${MIN_INTERVAL_MS}, ${MAX_INTERVAL_MS}], got ${JSON.stringify(rawInterval)}`,
      };
    }
    intervalMs = value;
  }

  return {
    ok: true,
    value: {
      help: false,
      url,
      ...(worldId !== undefined ? { worldId } : {}),
      participantKey,
      ...(token !== undefined ? { token } : {}),
      durationSec,
      durationMs,
      intervalMs,
      json,
      quiet,
    },
  };
}

export function formatTownAutopilotSummary(summary: TownAutopilotSummary): string {
  const lines: string[] = [
    "town autopilot summary",
    `  participant: ${summary.participantKey}${
      summary.entityId !== null ? ` (entity ${summary.entityId})` : ""
    }`,
    `  world: ${summary.worldId ?? "-"} ${summary.url}`,
    `  stopReason: ${summary.stopReason ?? "running"} (exit ${summary.exitCode})`,
    `  duration: ${(summary.durationMs / 1000).toFixed(2)}s decisions=${summary.decisions} tick=${summary.tick} game=${summary.game ?? "-"}`,
    `  commands: sent=${summary.commandsSent} ok=${summary.commandsOk} errors=${summary.commandsErrors} pending=${summary.commandsPending}`,
    `  actions: ${Object.entries(summary.actions)
      .map(([name, count]) => `${name}=${count}`)
      .join(" ")}`,
    `  movement: distance=${summary.distanceMoved.toFixed(2)} tiles samples=${summary.positionsSampled} skippedTargets=${summary.targetsSkipped}`,
    `  chats: sent=${summary.chatsSent} seen=${summary.chatMessagesSeen} last=${summary.lastChat ?? "-"}`,
    `  visited: places=${summary.placesVisited.join(",") || "-"} pois=${summary.poisVisited.join(",") || "-"} buildings=${summary.buildingsVisited.join(",") || "-"} regions=${summary.regionsVisited.join(",") || "-"}`,
    `  observed: residents=${summary.residentsObserved} animals=${summary.animalsObserved} roles=${JSON.stringify(summary.residentsByRole)} species=${JSON.stringify(summary.animalsBySpecies)}`,
    `  events: seen=${summary.eventsSeen} byName=${JSON.stringify(summary.eventsByName)}`,
  ];
  const positionText =
    summary.final.position !== null
      ? `(${summary.final.position.x.toFixed(2)}, ${summary.final.position.y.toFixed(2)})`
      : "-";
  const tileText =
    summary.final.tile !== null
      ? `${summary.final.tile.name ?? summary.final.tile.code ?? "?"}@${summary.final.tile.x},${summary.final.tile.y}`
      : "-";
  lines.push(
    `  final: space=${summary.final.space ?? "-"} position=${positionText} tile=${tileText} region=${summary.final.region?.name ?? "-"} target=${summary.final.target ?? "-"}`,
  );
  if (summary.lastReject !== null) lines.push(`  lastReject: ${summary.lastReject}`);
  if (summary.lastCommandError !== null) lines.push(`  lastCommandError: ${summary.lastCommandError}`);
  if (summary.lastError !== null) {
    lines.push(`  lastError: ${summary.lastError.code}: ${summary.lastError.message}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return resolve(invoked) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const parsed = parseTownAutopilotArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    process.stderr.write(`town-autopilot: ${parsed.error}\n`);
    process.stderr.write("town-autopilot: try --help for usage\n");
    process.exitCode = 2;
    return;
  }
  const config = parsed.value;
  if (config.help) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const token = config.token;
  const writeLog = (line: string): void => {
    const safe =
      token !== undefined && token.length > 0 ? line.split(token).join("[redacted]") : line;
    process.stderr.write(safe + "\n");
  };
  const controller = new AbortController();
  const onSigint = (): void => {
    if (!config.quiet) writeLog("received SIGINT, shutting down");
    controller.abort();
  };
  const onSigterm = (): void => {
    if (!config.quiet) writeLog("received SIGTERM, shutting down");
    controller.abort();
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  let summary: TownAutopilotSummary;
  try {
    summary = await runTownAutopilot({
      url: config.url,
      ...(config.worldId !== undefined ? { worldId: config.worldId } : {}),
      participantKey: config.participantKey,
      ...(token !== undefined ? { token } : {}),
      durationMs: config.durationMs,
      intervalMs: config.intervalMs,
      quiet: config.quiet,
      log: writeLog,
      WebSocket: WebSocket as unknown as WebSocketCtor,
      signal: controller.signal,
    });
  } catch (error) {
    const rawMessage = describeError(error);
    const safe =
      token !== undefined && token.length > 0
        ? rawMessage.split(token).join("[redacted]")
        : rawMessage;
    process.stderr.write(`town-autopilot: fatal: ${safe}\n`);
    process.exitCode = 1;
    return;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
  if (config.json) {
    process.stdout.write(JSON.stringify(summary) + "\n");
  } else {
    process.stdout.write(formatTownAutopilotSummary(summary) + "\n");
  }
  process.exitCode = summary.exitCode;
}

if (isDirectRun()) {
  void runCli().catch((error: unknown) => {
    process.stderr.write(`town-autopilot: fatal: ${describeError(error)}\n`);
    process.exitCode = 1;
  });
}
