/**
 * Dependency-free MCP (Model Context Protocol) stdio server that joins a
 * persistent world as a real participant through the generated TS SDK.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. Only protocol
 * messages are written to stdout; diagnostics go to stderr (or options.log).
 *
 * The agent connects once at startup. It never reconnects automatically: after
 * a reject or disconnect it stays alive serving world_status so the caller can
 * inspect lastReject/lastError, and world_command/world_wait fail fast.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorldClient, type WebSocketCtor } from "../sdk/ts/WorldClient.js";
import {
  PROTOCOL_VERSION,
  worldUrl,
  type CommandResultMessage,
  type ErrorMessage,
  type RejectMessage,
  type StateMessage,
  type WelcomeMessage,
  type WireEntity,
  type WireEvent,
} from "../sdk/ts/protocol.js";

export interface McpWorldAgentOptions {
  /** Base WebSocket URL, e.g. ws://127.0.0.1:3000 (may already include a path). */
  url: string;
  /** When set, connect to worldUrl(url, worldId) instead of url. */
  worldId?: string;
  /** Default `ai-agent-<random>`; never require the user to supply one. */
  participantKey?: string;
  /** Optional hello token; never logged. */
  token?: string;
  /** Default process.stdin. */
  input?: NodeJS.ReadableStream;
  /** Default process.stdout. */
  output?: NodeJS.WritableStream;
  /** Default writes one line to process.stderr. */
  log?: (line: string) => void;
  /** WebSocket constructor passed through to WorldClient (tests inject `ws`). */
  WebSocket?: WebSocketCtor;
  /** Default wait for world_command when waitMs is omitted. Default 3000. */
  commandTimeoutMs?: number;
  /** Wait for welcome/reject before giving up on the initial connect. Default 3000. */
  connectTimeoutMs?: number;
}

export interface McpWorldAgentHandle {
  readonly client: WorldClient;
  /** Stop reading input, reject pending waits, close client/socket. Idempotent. */
  close(): Promise<void>;
  /** Resolves on welcome, reject, close, connect failure or timeout. */
  readonly ready: Promise<void>;
  /** Await `ready` with a caller-supplied timeout (rejects on timeout). */
  waitForConnectedOrRejected(timeoutMs: number): Promise<void>;
}

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

const SERVER_NAME = "persistent-world-agent";
const SERVER_VERSION = "0.1.0";
const DEFAULT_MCP_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_WORLD_URL = "ws://127.0.0.1:3000";
const DEFAULT_COMMAND_TIMEOUT_MS = 3000;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
const MAX_RECENT_EVENTS = 100;
const MAX_EVENT_PAYLOAD_CHARS = 2000;
const DEFAULT_OBSERVE_LIMIT = 200;
const MAX_OBSERVE_LIMIT = 500;
const DEFAULT_EVENT_LIMIT = 30;
const MAX_EVENT_LIMIT = 100;
const DEFAULT_WAIT_MS = 5000;
const MAX_WAIT_MS = 30000;
const DEFAULT_SPACE = "default";
const MAX_SPACE_LENGTH = 64;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const LEGACY_SYMBOL_BY_BIOME_ID: Readonly<Record<number, string>> = {
  0: "~",
  1: ".",
  2: ",",
  3: "T",
  4: "^",
  5: "=",
};

/**
 * ASCII symbols keyed by biome name. Survival Island names map to the original
 * symbols; Town's 17 tile/biome codes each get a distinct symbol so e.g.
 * forest and deep_forest are never conflated.
 */
const SYMBOL_BY_BIOME_NAME: Readonly<Record<string, string>> = {
  water: "~",
  sand: ".",
  grass: ",",
  forest: "T",
  rock: "^",
  path: "=",
  road: "=",
  plaza: "+",
  farmland: "f",
  pasture: "p",
  building: "#",
  door: "D",
  bridge: "b",
  deep_forest: "F",
  meadow: "m",
  wetland: "w",
  orchard: "o",
  trail: "-",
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

type JsonRpcId = string | number | null;

type ToolName =
  | "world_status"
  | "world_observe"
  | "world_map"
  | "world_content"
  | "world_command"
  | "world_wait";

interface StoredEvent {
  name: string;
  tick: number;
  payload?: unknown;
}

interface ToolDefinition {
  name: ToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}

interface PendingCommand {
  settle(outcome: CommandOutcome): void;
}

type CommandOutcome =
  | { kind: "result"; result: CommandResultMessage }
  | { kind: "timeout" }
  | { kind: "closed" };

interface TickWaiter {
  targetTick: number;
  resolve: () => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

interface ObserveArgs {
  radius?: number;
  limit: number;
  includeEvents: boolean;
  eventLimit: number;
}

interface CommandArgs {
  name: string;
  hasPayload: boolean;
  payload: unknown;
  waitMs: number;
}

interface WaitArgs {
  ticks: number;
  ms: number;
}

interface MapArgs {
  format: "json" | "ascii";
  space?: string;
  /** Optional ASCII viewport (0-based map tiles); only applied to format "ascii". */
  window?: { x: number; y: number; width: number; height: number } | null;
}

interface ContentArgs {
  summary: boolean;
}

interface AsciiMap {
  width: number;
  height: number;
  biomes: Record<string, unknown>;
  rows: string[];
  legend: Record<string, string | number>;
  space?: string;
  name?: string;
  window?: { x: number; y: number; width: number; height: number };
  totalWidth?: number;
  totalHeight?: number;
  tileLegend?: Record<string, Record<string, unknown>>;
  summary?: Record<string, unknown>;
}

class InvalidParamsError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "InvalidParamsError";
  }
}

class WaitTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WaitTimeoutError";
  }
}

class AgentClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentClosedError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function defaultParticipantKey(): string {
  return `ai-agent-${randomBytes(4).toString("hex")}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeTimeout(value: number | undefined, fallback: number, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  const floored = Math.max(1, Math.floor(value));
  return max !== undefined ? Math.min(max, floored) : floored;
}

function chunkToString(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString("utf8");
  return String(chunk);
}

function cloneJsonObjectPayload(payload: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(payload)) return null;
  try {
    const clone: unknown = JSON.parse(JSON.stringify(payload));
    return isPlainRecord(clone) ? clone : null;
  } catch {
    return null;
  }
}

function biomeInfoForTile(
  map: Record<string, unknown>,
  biomes: Record<string, unknown>,
  key: string,
): { name: string | null; legendEntry: Record<string, unknown> | null; biomeValue: string | number | null } {
  let name: string | null = null;
  let biomeValue: string | number | null = null;
  if (hasOwn(biomes, key)) {
    const biome = biomes[key];
    if (typeof biome === "string" || typeof biome === "number") {
      biomeValue = biome;
      if (typeof biome === "string" && biome.length > 0) name = biome;
    }
  }
  let legendEntry: Record<string, unknown> | null = null;
  if (isPlainRecord(map.legend) && hasOwn(map.legend, key)) {
    const raw = map.legend[key];
    if (isPlainRecord(raw)) {
      legendEntry = raw;
      if (name === null && typeof raw.name === "string" && raw.name.length > 0) name = raw.name;
    } else if (typeof raw === "string" && raw.length > 0) {
      if (name === null) name = raw;
      if (biomeValue === null) biomeValue = raw;
    }
  }
  if (name === null && legendEntry !== null && typeof legendEntry.label === "string") {
    name = legendEntry.label;
  }
  return { name, legendEntry, biomeValue };
}

function buildAsciiMap(
  map: Record<string, unknown>,
  window?: { x: number; y: number; width: number; height: number } | null,
): AsciiMap | null {
  const width = map.width;
  const height = map.height;
  if (typeof width !== "number" || !Number.isInteger(width) || width <= 0) return null;
  if (typeof height !== "number" || !Number.isInteger(height) || height <= 0) return null;
  const tiles = map.tiles;
  if (!Array.isArray(tiles) || tiles.length < width * height) return null;

  const rawBiomes = map.biomes;
  const biomes: Record<string, unknown> = isPlainRecord(rawBiomes) ? rawBiomes : {};
  const rawLegend = isPlainRecord(map.legend) ? map.legend : null;
  const startX = window !== undefined && window !== null ? window.x : 0;
  const startY = window !== undefined && window !== null ? window.y : 0;
  const viewWidth = window !== undefined && window !== null ? window.width : width;
  const viewHeight = window !== undefined && window !== null ? window.height : height;
  const rows: string[] = [];
  const legend: Record<string, string | number> = {};
  const tileLegend: Record<string, Record<string, unknown>> = {};

  for (let viewY = 0; viewY < viewHeight; viewY += 1) {
    const y = startY + viewY;
    let row = "";
    for (let viewX = 0; viewX < viewWidth; viewX += 1) {
      const x = startX + viewX;
      const tile: unknown = tiles[y * width + x];
      const key = String(tile);
      const info = biomeInfoForTile(map, biomes, key);
      const namedSymbol = info.name !== null ? SYMBOL_BY_BIOME_NAME[info.name] : undefined;
      const legacySymbol =
        typeof tile === "number" ? LEGACY_SYMBOL_BY_BIOME_ID[tile] : undefined;
      const symbol =
        typeof namedSymbol === "string"
          ? namedSymbol
          : typeof legacySymbol === "string"
            ? legacySymbol
            : "?";
      row += symbol;
      if (!hasOwn(legend, symbol)) {
        legend[symbol] =
          info.biomeValue !== null
            ? info.biomeValue
            : info.name !== null
              ? info.name
              : key;
        if (rawLegend !== null && info.legendEntry !== null) {
          const entry: Record<string, unknown> = { code: key, ...info.legendEntry };
          if (info.name !== null) entry.name = info.name;
          tileLegend[symbol] = entry;
        }
      }
    }
    rows.push(row);
  }

  const ascii: AsciiMap = { width, height, biomes, rows, legend };
  if (typeof map.space === "string") ascii.space = map.space;
  if (typeof map.name === "string") ascii.name = map.name;
  if (window !== undefined && window !== null) {
    ascii.window = { x: startX, y: startY, width: viewWidth, height: viewHeight };
    ascii.totalWidth = width;
    ascii.totalHeight = height;
  }
  if (Object.keys(tileLegend).length > 0) ascii.tileLegend = tileLegend;

  const hasSummaryData =
    typeof map.game === "string" ||
    Array.isArray(map.regions) ||
    Array.isArray(map.places) ||
    Array.isArray(map.buildings) ||
    Array.isArray(map.pois);
  if (hasSummaryData) {
    const summary: Record<string, unknown> = {};
    if (typeof map.game === "string") summary.game = map.game;
    const regions: Array<Record<string, unknown>> = [];
    if (Array.isArray(map.regions)) {
      for (const raw of map.regions) {
        if (!isPlainRecord(raw)) continue;
        if (typeof raw.id !== "string") continue;
        regions.push({
          id: raw.id,
          ...(typeof raw.name === "string" ? { name: raw.name } : {}),
          ...(typeof raw.type === "string" ? { type: raw.type } : {}),
          ...(typeof raw.x0 === "number" ? { x0: raw.x0 } : {}),
          ...(typeof raw.y0 === "number" ? { y0: raw.y0 } : {}),
          ...(typeof raw.x1 === "number" ? { x1: raw.x1 } : {}),
          ...(typeof raw.y1 === "number" ? { y1: raw.y1 } : {}),
        });
      }
    }
    const places: Array<Record<string, unknown>> = [];
    if (Array.isArray(map.places)) {
      for (const raw of map.places) {
        if (!isPlainRecord(raw)) continue;
        if (typeof raw.id !== "string") continue;
        places.push({
          id: raw.id,
          ...(typeof raw.kind === "string" ? { kind: raw.kind } : {}),
          ...(typeof raw.type === "string" ? { type: raw.type } : {}),
          ...(typeof raw.name === "string" ? { name: raw.name } : {}),
          ...(typeof raw.tileX === "number" ? { tileX: raw.tileX } : {}),
          ...(typeof raw.tileY === "number" ? { tileY: raw.tileY } : {}),
        });
      }
    }
    if (regions.length > 0) summary.regions = regions;
    if (places.length > 0) {
      summary.places = places;
      summary.counts = {
        regions: regions.length,
        places: places.length,
        buildings: places.filter((place) => place.kind === "building").length,
        pois: places.filter((place) => place.kind === "poi").length,
      };
    } else if (regions.length > 0) {
      summary.counts = { regions: regions.length };
    }
    if (Object.keys(summary).length > 0) ascii.summary = summary;
  }
  return ascii;
}

function summarizeContentPayload(content: Record<string, unknown>): Record<string, unknown> {
  const residentsRaw = content.residents;
  if (!Array.isArray(residentsRaw) || residentsRaw.length === 0) return content;
  const byRole: Record<string, number> = {};
  const byAgeGroup: Record<string, number> = {};
  const compactResidents: Array<Record<string, unknown>> = [];
  for (const raw of residentsRaw) {
    if (!isPlainRecord(raw)) continue;
    if (typeof raw.role === "string") byRole[raw.role] = (byRole[raw.role] ?? 0) + 1;
    if (typeof raw.ageGroup === "string") {
      byAgeGroup[raw.ageGroup] = (byAgeGroup[raw.ageGroup] ?? 0) + 1;
    }
    compactResidents.push({
      ...(typeof raw.id === "string" ? { id: raw.id } : {}),
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.role === "string" ? { role: raw.role } : {}),
      ...(typeof raw.ageGroup === "string" ? { ageGroup: raw.ageGroup } : {}),
      ...(typeof raw.homeId === "string" ? { homeId: raw.homeId } : {}),
      ...(typeof raw.workplaceId === "string" ? { workplaceId: raw.workplaceId } : {}),
    });
  }
  return {
    ...content,
    summarized: true,
    residents: {
      count: residentsRaw.length,
      byRole,
      byAgeGroup,
      items: compactResidents,
    },
  };
}

// ---------------------------------------------------------------------------
// Argument validation (manual, mirroring the JSON Schemas below)
// ---------------------------------------------------------------------------

function assertNoUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new InvalidParamsError(`unknown argument "${key}"`);
  }
}

function validateStatusArgs(args: Record<string, unknown>): void {
  assertNoUnknownKeys(args, []);
}

function validateObserveArgs(args: Record<string, unknown>): ObserveArgs {
  assertNoUnknownKeys(args, ["radius", "limit", "includeEvents", "eventLimit"]);
  const result: ObserveArgs = {
    limit: DEFAULT_OBSERVE_LIMIT,
    includeEvents: true,
    eventLimit: DEFAULT_EVENT_LIMIT,
  };
  if (hasOwn(args, "radius")) {
    const radius = args.radius;
    if (typeof radius !== "number" || !Number.isFinite(radius) || radius <= 0) {
      throw new InvalidParamsError("radius must be a positive finite number");
    }
    result.radius = radius;
  }
  if (hasOwn(args, "limit")) {
    const limit = args.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_OBSERVE_LIMIT) {
      throw new InvalidParamsError(`limit must be an integer in [1, ${MAX_OBSERVE_LIMIT}]`);
    }
    result.limit = limit;
  }
  if (hasOwn(args, "includeEvents")) {
    if (typeof args.includeEvents !== "boolean") {
      throw new InvalidParamsError("includeEvents must be a boolean");
    }
    result.includeEvents = args.includeEvents;
  }
  if (hasOwn(args, "eventLimit")) {
    const eventLimit = args.eventLimit;
    if (
      typeof eventLimit !== "number" ||
      !Number.isInteger(eventLimit) ||
      eventLimit < 1 ||
      eventLimit > MAX_EVENT_LIMIT
    ) {
      throw new InvalidParamsError(`eventLimit must be an integer in [1, ${MAX_EVENT_LIMIT}]`);
    }
    result.eventLimit = eventLimit;
  }
  return result;
}

function validateCommandArgs(
  args: Record<string, unknown>,
  defaultWaitMs: number,
): CommandArgs {
  assertNoUnknownKeys(args, ["name", "payload", "waitMs"]);
  const name = args.name;
  if (typeof name !== "string" || name.length < 1 || name.length > 64) {
    throw new InvalidParamsError("name must be a string of length 1..64");
  }
  let waitMs = defaultWaitMs;
  if (hasOwn(args, "waitMs")) {
    const raw = args.waitMs;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_WAIT_MS) {
      throw new InvalidParamsError(`waitMs must be an integer in [1, ${MAX_WAIT_MS}]`);
    }
    waitMs = raw;
  }
  const hasPayload = hasOwn(args, "payload");
  return {
    name,
    hasPayload,
    payload: hasPayload ? args.payload : undefined,
    waitMs,
  };
}

function validateWaitArgs(args: Record<string, unknown>): WaitArgs {
  assertNoUnknownKeys(args, ["ticks", "ms"]);
  let ticks = 1;
  if (hasOwn(args, "ticks")) {
    const raw = args.ticks;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 1000) {
      throw new InvalidParamsError("ticks must be an integer in [1, 1000]");
    }
    ticks = raw;
  }
  let ms = DEFAULT_WAIT_MS;
  if (hasOwn(args, "ms")) {
    const raw = args.ms;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_WAIT_MS) {
      throw new InvalidParamsError(`ms must be an integer in [1, ${MAX_WAIT_MS}]`);
    }
    ms = raw;
  }
  return { ticks, ms };
}

function validateMapArgs(args: Record<string, unknown>): MapArgs {
  assertNoUnknownKeys(args, ["format", "space", "x", "y", "width", "height"]);
  let format: "json" | "ascii" = "json";
  if (hasOwn(args, "format")) {
    const rawFormat = args.format;
    if (rawFormat !== "json" && rawFormat !== "ascii") {
      throw new InvalidParamsError('format must be "json" or "ascii"');
    }
    format = rawFormat;
  }
  const result: MapArgs = { format };
  if (hasOwn(args, "space")) {
    const space = args.space;
    if (
      typeof space !== "string" ||
      space.length < 1 ||
      space.length > MAX_SPACE_LENGTH ||
      CONTROL_CHAR_PATTERN.test(space)
    ) {
      throw new InvalidParamsError(
        `space must be a string of length 1..${MAX_SPACE_LENGTH} without control characters`,
      );
    }
    result.space = space;
  }
  const windowKeys = ["x", "y", "width", "height"] as const;
  const hasWindow = windowKeys.some((key) => hasOwn(args, key));
  if (hasWindow) {
    const readCoordinate = (key: "x" | "y", fallback: number): number => {
      if (!hasOwn(args, key)) return fallback;
      const value = args[key];
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        !Number.isSafeInteger(value)
      ) {
        throw new InvalidParamsError(`${key} must be a non-negative integer`);
      }
      return value;
    };
    const readSize = (
      key: "width" | "height",
      fallback: number | null,
    ): number | null => {
      if (!hasOwn(args, key)) return fallback;
      const value = args[key];
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 1 ||
        !Number.isSafeInteger(value)
      ) {
        throw new InvalidParamsError(`${key} must be a positive integer`);
      }
      return value;
    };
    const x = readCoordinate("x", 0);
    const y = readCoordinate("y", 0);
    const rawWidth = readSize("width", null);
    const rawHeight = readSize("height", null);
    result.window = {
      x,
      y,
      width: rawWidth ?? 0,
      height: rawHeight ?? 0,
    };
  }
  return result;
}

function validateContentArgs(args: Record<string, unknown>): ContentArgs {
  assertNoUnknownKeys(args, ["summary"]);
  let summary = false;
  if (hasOwn(args, "summary")) {
    if (typeof args.summary !== "boolean") {
      throw new InvalidParamsError("summary must be a boolean");
    }
    summary = args.summary;
  }
  return { summary };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

function buildToolDefinitions(defaultCommandWaitMs: number): ToolDefinition[] {
  return [
    {
      name: "world_status",
      description:
        "Report the MCP agent's world connection status: participant identity, joined state, session/entity ids, world tick, entity count, detected game (e.g. \"town\" or survival), entity kind/role counts (residents, animals, visitors), current space and last rejection/error. Works before joining and after a rejection.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "world_observe",
      description:
        "Observe the world as currently known to the agent: own entity, visible entities with their replicated components (optionally filtered by Euclidean radius around the self entity, sorted by distance or id, and limited), and recent events including travel notices and town events/chat (map/content events are summarized as {name, tick}).",
      inputSchema: {
        type: "object",
        properties: {
          radius: {
            type: "number",
            exclusiveMinimum: 0,
            description: "Only include entities within this distance of the own entity in the same space.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_OBSERVE_LIMIT,
            default: DEFAULT_OBSERVE_LIMIT,
            description: "Maximum number of entities to return.",
          },
          includeEvents: {
            type: "boolean",
            default: true,
            description: "Include recent world events in the observation.",
          },
          eventLimit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_EVENT_LIMIT,
            default: DEFAULT_EVENT_LIMIT,
            description: "Maximum number of recent events to return.",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "world_map",
      description:
        "Return the most recently received map payload for a space (multi-region worlds such as Survival Island cache one map per space). format \"json\" (default) returns the raw payload; format \"ascii\" renders tile rows and a symbol legend. Works for both Survival Island (5 biomes) and Town (17 tile codes incl. deep_forest F, meadow m, wetland w, orchard o, trail -, building #, door D, road =, plaza +, bridge b); optional x/y/width/height crops a window of the ASCII grid (useful for Town's 128x128 map). Town ASCII results also include tileLegend and a regions/places summary.",
      inputSchema: {
        type: "object",
        properties: {
          format: {
            type: "string",
            enum: ["json", "ascii"],
            default: "json",
            description: "Output format: raw JSON payload or ASCII tile rows with legend.",
          },
          space: {
            type: "string",
            minLength: 1,
            maxLength: MAX_SPACE_LENGTH,
            pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$",
            description:
              "Space id to read (e.g. \"default\" or \"islet\"); defaults to the agent's current space.",
          },
          x: {
            type: "integer",
            minimum: 0,
            description: "ASCII window start tile x (default 0).",
          },
          y: {
            type: "integer",
            minimum: 0,
            description: "ASCII window start tile y (default 0).",
          },
          width: {
            type: "integer",
            minimum: 1,
            description: "ASCII window width in tiles (default: to the map's right edge).",
          },
          height: {
            type: "integer",
            minimum: 1,
            description: "ASCII window height in tiles (default: to the map's bottom edge).",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "world_content",
      description:
        "Return the most recently received content event payload (Survival Island: items/recipes/trades; Town: roles, residents, places, biomeLabels, animals, commands). Pass summary=true to compact a large resident list into counts by role/age group plus compact per-resident rows while keeping the rest of the content.",
      inputSchema: {
        type: "object",
        properties: {
          summary: {
            type: "boolean",
            default: false,
            description: "Compact large resident lists (Town) into counts plus small rows.",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "world_command",
      description:
        "Send a gameplay command to the world server and wait for its commandResult acknowledgement (matched by requestId). Returns ok/error, tick, requestId and non-map/content events observed after sending. Survival Island commands: move, gather, use, craft, place, plant, drink, attack, say, refuel, loot. Town commands: move {dx,dy} (visitor direction) and say {text} (short chat). Forbidden/unknown commands are reported by the server as ok:false.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            description: "Game command name registered by the world server.",
          },
          payload: {
            description: "Optional JSON payload passed to the command handler.",
          },
          waitMs: {
            type: "integer",
            minimum: 1,
            maximum: MAX_WAIT_MS,
            default: defaultCommandWaitMs,
            description: "How long to wait for commandResult before returning a timeout.",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    {
      name: "world_wait",
      description:
        "Wait until the world tick observed by the agent advances by at least `ticks` from the current tick, or until `ms` elapses.",
      inputSchema: {
        type: "object",
        properties: {
          ticks: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            default: 1,
            description: "Number of simulation ticks to wait for.",
          },
          ms: {
            type: "integer",
            minimum: 1,
            maximum: MAX_WAIT_MS,
            default: DEFAULT_WAIT_MS,
            description: "Maximum time to wait in milliseconds.",
          },
        },
        additionalProperties: false,
      },
    },
  ];
}

function toolSuccess(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function toolError(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// MCP stdio world agent
// ---------------------------------------------------------------------------

export function startMcpWorldAgent(options: McpWorldAgentOptions): McpWorldAgentHandle {
  if (
    options === null ||
    typeof options !== "object" ||
    typeof options.url !== "string" ||
    options.url.length === 0
  ) {
    throw new Error("startMcpWorldAgent: options.url must be a non-empty string");
  }

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const log: (line: string) => void =
    options.log ??
    ((line: string) => {
      process.stderr.write(line + "\n");
    });

  const safeLog = (line: string): void => {
    try {
      log(line);
    } catch {
      // A broken diagnostic logger must never crash the agent.
    }
  };

  const worldId = options.worldId;
  const effectiveUrl = worldId !== undefined ? worldUrl(options.url, worldId) : options.url;
  const participantKey =
    options.participantKey !== undefined && options.participantKey.length > 0
      ? options.participantKey
      : defaultParticipantKey();
  const defaultCommandWaitMs = normalizeTimeout(
    options.commandTimeoutMs,
    DEFAULT_COMMAND_TIMEOUT_MS,
    MAX_WAIT_MS,
  );
  const connectTimeoutMs = normalizeTimeout(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);

  const client = new WorldClient({
    url: effectiveUrl,
    participantKey,
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.WebSocket !== undefined ? { WebSocket: options.WebSocket } : {}),
  });

  // -------------------------------------------------------------------------
  // Agent-side world state
  // -------------------------------------------------------------------------

  let joined = false;
  let connected = false;
  let welcome: WelcomeMessage | null = null;
  let lastReject: string | null = null;
  let lastError: { code: string; message: string } | null = null;
  let lastStateTick = 0;

  const recentEvents: Array<{ seq: number; event: StoredEvent }> = [];
  let eventSeqCounter = 0;
  // Full map/content payloads are cached separately because the event log
  // keeps only small { name, tick } markers for them. Maps are keyed by space
  // because multi-region worlds deliver one map per space.
  const mapDataBySpace = new Map<string, Record<string, unknown>>();
  let contentData: Record<string, unknown> | null = null;
  let lastTravelSpace: string | null = null;

  const pendingCommands = new Map<string, PendingCommand>();
  const tickWaiters = new Set<TickWaiter>();

  let readyResolved = false;
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  let connectTimer: NodeJS.Timeout | null = null;

  function markReady(): void {
    if (readyResolved) return;
    readyResolved = true;
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    resolveReady();
  }

  function waitForConnectedOrRejected(timeoutMs: number): Promise<void> {
    if (readyResolved) return Promise.resolve();
    return new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rejectPromise(new Error(`timeout waiting for welcome/reject after ${timeoutMs}ms`));
      }, timeoutMs);
      ready.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  function cacheEventPayload(event: WireEvent): void {
    if (event.name === "map") {
      const copy = cloneJsonObjectPayload(event.payload);
      if (copy === null) return;
      const space =
        typeof copy.space === "string" && copy.space.length > 0 ? copy.space : DEFAULT_SPACE;
      mapDataBySpace.set(space, copy);
      return;
    }
    if (event.name === "content") {
      const copy = cloneJsonObjectPayload(event.payload);
      if (copy === null) return;
      contentData = copy;
      return;
    }
    if (event.name === "travel" && isPlainRecord(event.payload)) {
      if (client.entityId === null || event.payload.entityId !== client.entityId) return;
      const toSpace = event.payload.toSpace;
      if (typeof toSpace === "string" && toSpace.length > 0) lastTravelSpace = toSpace;
    }
  }

  function clearCachedPayloads(): void {
    mapDataBySpace.clear();
    contentData = null;
    lastTravelSpace = null;
  }

  function resolveCurrentSpace(): string {
    const entityId = client.entityId;
    if (entityId !== null) {
      const self = client.entities.get(entityId);
      const space = self?.transform?.space;
      if (typeof space === "string" && space.length > 0) return space;
    }
    if (lastTravelSpace !== null) return lastTravelSpace;
    return DEFAULT_SPACE;
  }

  function storeEvent(event: WireEvent, tick: number): StoredEvent {
    if (event.name === "map" || event.name === "content") {
      // Never buffer large payloads for snapshot-like events.
      return { name: event.name, tick };
    }
    if (event.payload === undefined) {
      return { name: event.name, tick };
    }
    let serialized: string | null = null;
    try {
      const json = JSON.stringify(event.payload);
      if (typeof json === "string") serialized = json;
    } catch {
      serialized = null;
    }
    if (serialized !== null && serialized.length > MAX_EVENT_PAYLOAD_CHARS) {
      return {
        name: event.name,
        tick,
        payload: { truncated: true, preview: serialized.slice(0, MAX_EVENT_PAYLOAD_CHARS) },
      };
    }
    return { name: event.name, tick, payload: event.payload };
  }

  function pushEvent(event: StoredEvent): void {
    eventSeqCounter += 1;
    recentEvents.push({ seq: eventSeqCounter, event });
    while (recentEvents.length > MAX_RECENT_EVENTS) {
      recentEvents.shift();
    }
  }

  function isContentEvent(event: StoredEvent): boolean {
    return event.name === "map" || event.name === "content";
  }

  function nonContentEventsSince(seq: number): StoredEvent[] {
    const result: StoredEvent[] = [];
    for (const entry of recentEvents) {
      if (entry.seq > seq && !isContentEvent(entry.event)) {
        result.push(entry.event);
      }
    }
    return result;
  }

  function observationEvents(limit: number): StoredEvent[] {
    const all = recentEvents.map((entry) => entry.event);
    const real = all.filter((event) => !isContentEvent(event));
    const selected = real.length > 0 ? real : all;
    return selected.slice(-limit);
  }

  function resolveTickWaiters(): void {
    for (const waiter of [...tickWaiters]) {
      if (lastStateTick >= waiter.targetTick) {
        tickWaiters.delete(waiter);
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  }

  function rejectTickWaiters(error: Error): void {
    for (const waiter of [...tickWaiters]) {
      tickWaiters.delete(waiter);
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  function waitForStateTick(targetTick: number, timeoutMs: number): Promise<void> {
    if (lastStateTick >= targetTick) return Promise.resolve();
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const waiter: TickWaiter = {
        targetTick,
        resolve: resolvePromise,
        reject: rejectPromise,
      };
      waiter.timer = setTimeout(() => {
        if (!tickWaiters.delete(waiter)) return;
        rejectPromise(new WaitTimeoutError(`timeout waiting for tick ${targetTick}`));
      }, timeoutMs);
      tickWaiters.add(waiter);
    });
  }

  function settlePendingClosed(): void {
    const entries = [...pendingCommands.values()];
    pendingCommands.clear();
    for (const entry of entries) {
      entry.settle({ kind: "closed" });
    }
  }

  function awaitCommandResult(requestId: string, waitMs: number): Promise<CommandOutcome> {
    return new Promise<CommandOutcome>((resolveOutcome) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = (outcome: CommandOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolveOutcome(outcome);
      };
      const entry: PendingCommand = { settle };
      pendingCommands.set(requestId, entry);
      timer = setTimeout(() => {
        if (pendingCommands.get(requestId) === entry) {
          pendingCommands.delete(requestId);
        }
        settle({ kind: "timeout" });
      }, waitMs);
    });
  }

  function notJoinedErrorCode(): "not_joined" | "not_connected" {
    if (welcome !== null && lastReject === null) return "not_connected";
    return "not_joined";
  }

  // -------------------------------------------------------------------------
  // Client events
  // -------------------------------------------------------------------------

  client.on("open", () => {
    connected = true;
  });

  client.on("welcome", (message: WelcomeMessage) => {
    // A fresh join starts a fresh world view; map/content will be re-delivered
    // by the game if it sends them on join.
    clearCachedPayloads();
    welcome = message;
    joined = true;
    connected = true;
    lastReject = null;
    safeLog(
      `joined world as ${message.participantKey} (session ${message.sessionId}, entity ${message.entityId === null ? "none" : String(message.entityId)})`,
    );
    markReady();
  });

  client.on("reject", (message: RejectMessage) => {
    lastReject = message.reason;
    joined = false;
    connected = false;
    clearCachedPayloads();
    safeLog(`join rejected: ${message.reason}`);
    markReady();
  });

  client.on("state", (message: StateMessage) => {
    lastStateTick = Math.max(lastStateTick, message.tick);
    if (Array.isArray(message.events)) {
      for (const raw of message.events) {
        if (typeof raw !== "object" || raw === null) continue;
        const candidate = raw as WireEvent;
        if (typeof candidate.name !== "string") continue;
        cacheEventPayload(candidate);
        pushEvent(storeEvent(candidate, message.tick));
      }
    }
    resolveTickWaiters();
  });

  client.on("commandResult", (message: CommandResultMessage) => {
    const pending = pendingCommands.get(message.requestId);
    if (pending === undefined) return;
    pendingCommands.delete(message.requestId);
    pending.settle({ kind: "result", result: message });
  });

  client.on("error", (message: ErrorMessage) => {
    lastError = { code: message.code, message: message.message };
  });

  client.on("close", (event: { code: number; reason: string }) => {
    connected = false;
    joined = false;
    clearCachedPayloads();
    settlePendingClosed();
    rejectTickWaiters(new AgentClosedError("connection closed"));
    safeLog(
      `connection closed (code ${event.code}${event.reason.length > 0 ? `: ${event.reason}` : ""})`,
    );
    markReady();
  });

  client.on("clientError", (error: Error) => {
    if (lastError?.code === "connect_timeout" || lastError?.code === "connect_failed") {
      // Keep the more specific connect failure reported by status.
      safeLog(`client error: ${error.message}`);
      return;
    }
    lastError = { code: "client_error", message: error.message };
    safeLog(`client error: ${error.message}`);
  });

  // -------------------------------------------------------------------------
  // Tool implementations
  // -------------------------------------------------------------------------

  function detectGameId(): string | null {
    if (contentData !== null && typeof contentData.game === "string" && contentData.game.length > 0) {
      return contentData.game;
    }
    for (const mapData of mapDataBySpace.values()) {
      if (typeof mapData.game === "string" && mapData.game.length > 0) return mapData.game;
    }
    if (
      contentData !== null &&
      isPlainRecord(contentData.items) &&
      Array.isArray(contentData.recipes) &&
      Array.isArray(contentData.trades) &&
      Array.isArray(contentData.quests)
    ) {
      return "survival";
    }
    for (const entity of client.entities.values()) {
      const components = isPlainRecord(entity.components) ? entity.components : {};
      if (
        entity.kind === "resident" ||
        entity.kind === "visitor" ||
        isPlainRecord(components.ResidentInfo) ||
        isPlainRecord(components.VisitorInfo) ||
        isPlainRecord(components.AnimalInfo)
      ) {
        return "town";
      }
    }
    return null;
  }

  function collectEntityCounts(): {
    entityKinds: Record<string, number>;
    counts: { residents: number; animals: number; visitors: number };
  } {
    const kindMap = new Map<string, number>();
    let residents = 0;
    let animals = 0;
    let visitors = 0;
    for (const entity of client.entities.values()) {
      const kind = typeof entity.kind === "string" ? entity.kind : "unknown";
      kindMap.set(kind, (kindMap.get(kind) ?? 0) + 1);
      const components = isPlainRecord(entity.components) ? entity.components : {};
      if (kind === "resident" || isPlainRecord(components.ResidentInfo)) {
        residents += 1;
      } else if (
        isPlainRecord(components.AnimalInfo) ||
        TOWN_ANIMAL_KINDS.has(kind)
      ) {
        animals += 1;
      } else if (kind === "visitor" || isPlainRecord(components.VisitorInfo)) {
        visitors += 1;
      }
    }
    const entityKinds: Record<string, number> = {};
    for (const kind of [...kindMap.keys()].sort()) {
      entityKinds[kind] = kindMap.get(kind) ?? 0;
    }
    return { entityKinds, counts: { residents, animals, visitors } };
  }

  function buildStatus(): Record<string, unknown> {
    const { entityKinds, counts } = collectEntityCounts();
    const status: Record<string, unknown> = {
      url: effectiveUrl,
      ...(worldId !== undefined ? { worldId } : {}),
      participantKey: welcome?.participantKey ?? participantKey,
      joined,
      sessionId: client.sessionId,
      entityId: client.entityId,
      tick: client.tick,
      tickRate: client.tickRate,
      entityCount: client.entities.size,
      game: detectGameId(),
      entityKinds,
      counts,
      currentSpace: resolveCurrentSpace(),
      connected,
    };
    if (lastReject !== null) status.lastReject = lastReject;
    if (lastError !== null) status.lastError = lastError;
    return status;
  }

  function buildObservation(args: ObserveArgs): unknown {
    if (!joined) {
      return {
        joined: false,
        tick: client.tick,
        self: null,
        entities: [],
        entityCount: 0,
        truncated: false,
        events: [],
      };
    }

    const selfEntity: WireEntity | null =
      client.entityId !== null ? client.entities.get(client.entityId) ?? null : null;
    const allEntities = [...client.entities.values()];
    const events = args.includeEvents ? observationEvents(args.eventLimit) : [];

    const entries: Array<{ entity: WireEntity; distance?: number }> = [];
    const origin = selfEntity?.transform;
    let sortedByDistance = false;
    if (args.radius !== undefined && origin !== undefined) {
      sortedByDistance = true;
      const radius = args.radius;
      for (const entity of allEntities) {
        const transform = entity.transform;
        if (transform === undefined || transform.space !== origin.space) continue;
        const distance = Math.hypot(transform.x - origin.x, transform.y - origin.y);
        if (distance <= radius) {
          entries.push({ entity, distance });
        }
      }
      entries.sort(
        (left, right) =>
          (left.distance ?? 0) - (right.distance ?? 0) || left.entity.id - right.entity.id,
      );
    } else {
      for (const entity of allEntities) entries.push({ entity });
      entries.sort((left, right) => left.entity.id - right.entity.id);
    }

    const truncated = entries.length > args.limit;
    const selected = entries.slice(0, args.limit);
    const entities: WireEntity[] = selected.map((entry) => {
      if (sortedByDistance && entry.distance !== undefined) {
        return { ...entry.entity, distance: entry.distance } as WireEntity & { distance: number };
      }
      return entry.entity;
    });

    return {
      joined: true,
      tick: client.tick,
      self: selfEntity,
      entities,
      entityCount: allEntities.length,
      truncated,
      events,
    };
  }

  async function runWorldCommand(args: CommandArgs): Promise<ToolResult> {
    if (!joined) {
      return toolError({ error: notJoinedErrorCode() });
    }
    if (!client.isOpen) {
      return toolError({ error: "not_connected" });
    }

    const startSeq = eventSeqCounter;
    let requestId: string;
    try {
      requestId = client.sendCommand(args.name, args.hasPayload ? args.payload : undefined);
    } catch (error) {
      safeLog(`sendCommand failed: ${describeError(error)}`);
      return toolError({ error: "not_connected" });
    }

    const outcome = await awaitCommandResult(requestId, args.waitMs);
    if (outcome.kind === "timeout") {
      return toolError({ ok: false, error: "timeout", requestId, tick: client.tick });
    }
    if (outcome.kind === "closed") {
      return toolError({ ok: false, error: "not_connected", requestId, tick: client.tick });
    }

    const result = outcome.result;
    const payload: Record<string, unknown> = {
      ok: result.ok,
      ...(result.error !== undefined ? { error: result.error } : {}),
      tick: result.tick,
      requestId: result.requestId,
      events: nonContentEventsSince(startSeq),
    };
    return toolSuccess(payload);
  }

  function runWorldMap(args: MapArgs): ToolResult {
    if (!joined) {
      return toolError({ error: "not_joined" });
    }
    const space = args.space ?? resolveCurrentSpace();
    const mapData = mapDataBySpace.get(space);
    if (mapData === undefined) {
      return toolError({
        error: "not_available",
        message: `map event for space '${space}' not received yet`,
      });
    }
    if (args.format === "json") {
      return toolSuccess(mapData);
    }
    let window: { x: number; y: number; width: number; height: number } | null = null;
    if (args.window !== undefined && args.window !== null) {
      const mapWidth = mapData.width;
      const mapHeight = mapData.height;
      if (
        typeof mapWidth !== "number" ||
        !Number.isInteger(mapWidth) ||
        mapWidth <= 0 ||
        typeof mapHeight !== "number" ||
        !Number.isInteger(mapHeight) ||
        mapHeight <= 0
      ) {
        return toolError({ error: "invalid_map_data" });
      }
      const x = args.window.x;
      const y = args.window.y;
      if (x >= mapWidth || y >= mapHeight) {
        return toolError({
          error: "invalid_window",
          message: `window origin (${x}, ${y}) is outside the ${mapWidth}x${mapHeight} map`,
        });
      }
      const requestedWidth = args.window.width > 0 ? args.window.width : mapWidth - x;
      const requestedHeight = args.window.height > 0 ? args.window.height : mapHeight - y;
      window = {
        x,
        y,
        width: Math.min(requestedWidth, mapWidth - x),
        height: Math.min(requestedHeight, mapHeight - y),
      };
    }
    const ascii = buildAsciiMap(mapData, window);
    if (ascii === null) {
      return toolError({ error: "invalid_map_data" });
    }
    return toolSuccess(ascii);
  }

  function runWorldContent(args: ContentArgs): ToolResult {
    if (!joined) {
      return toolError({ error: "not_joined" });
    }
    if (contentData === null) {
      return toolError({ error: "not_available", message: "content event not received yet" });
    }
    if (args.summary) {
      return toolSuccess(summarizeContentPayload(contentData));
    }
    return toolSuccess(contentData);
  }

  async function runWorldWait(args: WaitArgs): Promise<ToolResult> {
    if (!joined) {
      return toolError({ error: notJoinedErrorCode() });
    }
    if (!client.isOpen) {
      return toolError({ error: "not_connected" });
    }

    const startTick = client.tick;
    const targetTick = startTick + args.ticks;
    const startSeq = eventSeqCounter;
    try {
      await waitForStateTick(targetTick, args.ms);
    } catch (error) {
      if (error instanceof WaitTimeoutError) {
        return toolError({ ok: false, error: "timeout", tick: client.tick });
      }
      if (error instanceof AgentClosedError) {
        return toolError({ ok: false, error: "not_connected", tick: client.tick });
      }
      throw error;
    }
    return toolSuccess({
      ok: true,
      tick: client.tick,
      entityCount: client.entities.size,
      events: nonContentEventsSince(startSeq),
    });
  }

  async function runTool(name: ToolName, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "world_status": {
        validateStatusArgs(args);
        return toolSuccess(buildStatus());
      }
      case "world_observe": {
        const parsed = validateObserveArgs(args);
        return toolSuccess(buildObservation(parsed));
      }
      case "world_map": {
        const parsed = validateMapArgs(args);
        return runWorldMap(parsed);
      }
      case "world_content": {
        const parsed = validateContentArgs(args);
        return runWorldContent(parsed);
      }
      case "world_command": {
        const parsed = validateCommandArgs(args, defaultCommandWaitMs);
        return await runWorldCommand(parsed);
      }
      case "world_wait": {
        const parsed = validateWaitArgs(args);
        return await runWorldWait(parsed);
      }
    }
  }

  // -------------------------------------------------------------------------
  // JSON-RPC 2.0 / MCP protocol handling
  // -------------------------------------------------------------------------

  const toolDefinitions = buildToolDefinitions(defaultCommandWaitMs);
  const toolNames = new Set<string>(toolDefinitions.map((tool) => tool.name));

  function sendMessage(message: unknown): void {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(message);
    } catch (error) {
      safeLog(`failed to serialize JSON-RPC response: ${describeError(error)}`);
      return;
    }
    if (typeof serialized !== "string") return;
    try {
      output.write(serialized + "\n");
    } catch (error) {
      safeLog(`failed to write JSON-RPC response: ${describeError(error)}`);
    }
  }

  function sendResult(id: JsonRpcId, result: unknown): void {
    sendMessage({ jsonrpc: "2.0", id, result });
  }

  function sendError(id: JsonRpcId, code: number, message: string): void {
    sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async function handleToolsCall(id: JsonRpcId, params: Record<string, unknown>): Promise<void> {
    const toolNameRaw = params.name;
    if (typeof toolNameRaw !== "string" || toolNameRaw.length === 0 || !toolNames.has(toolNameRaw)) {
      sendError(id, -32602, "Invalid params");
      return;
    }
    const toolName = toolNameRaw as ToolName;

    let rawArgs: unknown = {};
    if (hasOwn(params, "arguments")) {
      rawArgs = params.arguments;
      if (!isPlainRecord(rawArgs)) {
        sendError(id, -32602, "Invalid params");
        return;
      }
    } else {
      rawArgs = {};
    }
    const args = rawArgs as Record<string, unknown>;

    try {
      const result = await runTool(toolName, args);
      sendResult(id, result);
    } catch (error) {
      if (error instanceof InvalidParamsError) {
        safeLog(`invalid tool arguments for ${toolName}: ${error.message}`);
        sendError(id, -32602, "Invalid params");
        return;
      }
      safeLog(`internal error in tool ${toolName}: ${describeError(error)}`);
      sendError(id, -32603, "Internal error");
    }
  }

  async function handleLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    if (!isPlainRecord(parsed)) {
      sendError(null, -32600, "Invalid Request");
      return;
    }

    const hasId = hasOwn(parsed, "id");
    const rawId = parsed.id;
    const idValid =
      rawId === null ||
      typeof rawId === "string" ||
      (typeof rawId === "number" && Number.isFinite(rawId));
    const responseId: JsonRpcId = hasId && idValid ? (rawId as JsonRpcId) : null;

    if (
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string" ||
      parsed.method.length === 0 ||
      (hasId && !idValid)
    ) {
      sendError(responseId, -32600, "Invalid Request");
      return;
    }

    const method = parsed.method;
    // Any notification (no id) gets no response.
    if (!hasId) return;

    let params: Record<string, unknown> = {};
    if (hasOwn(parsed, "params")) {
      if (!isPlainRecord(parsed.params)) {
        sendError(responseId, -32600, "Invalid Request");
        return;
      }
      params = parsed.params;
    }

    switch (method) {
      case "initialize": {
        const requestedProtocol = params.protocolVersion;
        sendResult(responseId, {
          protocolVersion:
            typeof requestedProtocol === "string"
              ? requestedProtocol
              : DEFAULT_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      }
      case "notifications/initialized": {
        sendResult(responseId, {});
        return;
      }
      case "ping": {
        sendResult(responseId, {});
        return;
      }
      case "tools/list": {
        sendResult(responseId, { tools: toolDefinitions });
        return;
      }
      case "tools/call": {
        await handleToolsCall(responseId, params);
        return;
      }
      default: {
        sendError(responseId, -32601, "Method not found");
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Input line framing and lifecycle
  // -------------------------------------------------------------------------

  let lineBuffer = "";

  const onData = (chunk: unknown): void => {
    lineBuffer += chunkToString(chunk);
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      let line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length > 0) {
        void handleLine(line).catch((error: unknown) => {
          safeLog(`unexpected line handler error: ${describeError(error)}`);
        });
      }
      newlineIndex = lineBuffer.indexOf("\n");
    }
  };

  const onInputError = (error: unknown): void => {
    safeLog(`stdin error: ${describeError(error)}`);
  };

  let closePromise: Promise<void> | null = null;

  function close(): Promise<void> {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      input.removeListener("data", onData);
      input.removeListener("end", onInputEnd);
      input.removeListener("close", onInputClose);
      input.removeListener("error", onInputError);
      try {
        input.pause();
      } catch {
        // Some custom streams may not implement pause; ignore.
      }
      joined = false;
      connected = false;
      clearCachedPayloads();
      settlePendingClosed();
      rejectTickWaiters(new AgentClosedError("agent closed"));
      try {
        client.close();
      } catch (error) {
        safeLog(`failed to close world client: ${describeError(error)}`);
      }
      markReady();
    })();
    return closePromise;
  }

  function onInputEnd(): void {
    void close();
  }

  function onInputClose(): void {
    void close();
  }

  input.on("data", onData);
  input.on("end", onInputEnd);
  input.on("close", onInputClose);
  input.on("error", onInputError);

  // Wait briefly for welcome/reject before giving up on the initial connect.
  connectTimer = setTimeout(() => {
    if (readyResolved) return;
    lastError = {
      code: "connect_timeout",
      message: `no welcome or reject within ${connectTimeoutMs}ms`,
    };
    connected = false;
    safeLog(`connect timeout after ${connectTimeoutMs}ms`);
    try {
      client.close();
    } catch {
      // best effort
    }
    markReady();
  }, connectTimeoutMs);
  connectTimer.unref?.();

  try {
    client.connect();
  } catch (error) {
    lastError = { code: "connect_failed", message: describeError(error) };
    connected = false;
    safeLog(`connect failed: ${describeError(error)}`);
    markReady();
  }

  const handle: McpWorldAgentHandle = {
    client,
    ready,
    waitForConnectedOrRejected,
    close,
  };
  return handle;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export interface ParsedMcpArgs {
  help: boolean;
  url: string;
  worldId?: string;
  participantKey: string;
  token?: string;
}

export type ParseMcpArgsResult =
  | { ok: true; value: ParsedMcpArgs }
  | { ok: false; error: string };

const USAGE = `Usage: tsx agents/mcp-server.ts [options]

MCP (stdio) agent that joins a persistent world server as a real participant.
Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout (wire protocol v${PROTOCOL_VERSION}).

Options:
  --url <ws-url>            World WebSocket URL (env WORLD_URL, default ${DEFAULT_WORLD_URL})
  --world-id <id>           Multi-world id; connects to <url>/worlds/<id> (env WORLD_ID)
  --participant-key <key>   Participant key (env PARTICIPANT_KEY, default ai-agent-<random>)
  --token <token>           Optional hello token (env AUTH_TOKEN; never logged)
  -h, --help                Show this help and exit`;

export function parseMcpArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParseMcpArgsResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return {
      ok: true,
      value: {
        help: true,
        url: DEFAULT_WORLD_URL,
        participantKey: defaultParticipantKey(),
      },
    };
  }

  let urlFlag: string | undefined;
  let worldIdFlag: string | undefined;
  let participantKeyFlag: string | undefined;
  let tokenFlag: string | undefined;

  const assignFlag = (name: string, value: string): string | null => {
    switch (name) {
      case "--url":
        urlFlag = value;
        return null;
      case "--world-id":
        worldIdFlag = value;
        return null;
      case "--participant-key":
        participantKeyFlag = value;
        return null;
      case "--token":
        tokenFlag = value;
        return null;
      default:
        return `unknown argument: ${name}`;
    }
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (!argument.startsWith("-")) {
      return { ok: false, error: `unexpected argument: ${argument}` };
    }
    const equalsIndex = argument.indexOf("=");
    if (equalsIndex > 0) {
      const flagName = argument.slice(0, equalsIndex);
      const flagValue = argument.slice(equalsIndex + 1);
      const error = assignFlag(flagName, flagValue);
      if (error !== null) return { ok: false, error };
      continue;
    }
    if (assignFlag(argument, "") !== null) {
      // Unknown flag; detect without consuming the next argument.
      return { ok: false, error: `unknown argument: ${argument}` };
    }
    const next = argv[index + 1];
    if (next === undefined) {
      return { ok: false, error: `missing value for ${argument}` };
    }
    index += 1;
    const error = assignFlag(argument, next);
    if (error !== null) return { ok: false, error };
  }

  const url = urlFlag ?? env.WORLD_URL ?? DEFAULT_WORLD_URL;
  if (url.length === 0) return { ok: false, error: "--url must not be empty" };

  const rawWorldId = worldIdFlag ?? env.WORLD_ID;
  const worldId =
    rawWorldId !== undefined && rawWorldId.length > 0 ? rawWorldId : undefined;

  const rawParticipantKey = participantKeyFlag ?? env.PARTICIPANT_KEY;
  const participantKey =
    rawParticipantKey !== undefined && rawParticipantKey.length > 0
      ? rawParticipantKey
      : defaultParticipantKey();

  const rawToken = tokenFlag ?? env.AUTH_TOKEN;
  const token = rawToken !== undefined && rawToken.length > 0 ? rawToken : undefined;

  return {
    ok: true,
    value: {
      help: false,
      url,
      ...(worldId !== undefined ? { worldId } : {}),
      participantKey,
      ...(token !== undefined ? { token } : {}),
    },
  };
}

function isDirectRun(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return resolve(invoked) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function runCli(): void {
  const parsed = parseMcpArgs(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    process.stderr.write(`mcp-server: ${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.value.help) {
    process.stdout.write(USAGE + "\n");
    return;
  }

  const config = parsed.value;
  const handle = startMcpWorldAgent({
    url: config.url,
    ...(config.worldId !== undefined ? { worldId: config.worldId } : {}),
    participantKey: config.participantKey,
    ...(config.token !== undefined ? { token: config.token } : {}),
    input: process.stdin,
    output: process.stdout,
  });

  let shuttingDown = false;
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`mcp-server: ${reason}, shutting down\n`);
    void handle.close().finally(() => {
      setImmediate(() => {
        process.exit(0);
      });
    });
  };

  process.once("SIGINT", () => shutdown("received SIGINT"));
  process.once("SIGTERM", () => shutdown("received SIGTERM"));
  process.stdin.once("end", () => shutdown("stdin closed"));
}

if (isDirectRun()) {
  runCli();
}
