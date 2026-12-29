/**
 * Generic HTTP operations server for a WorldHost or a WorldManager.
 *
 * Public endpoints:
 * - GET /health                 JSON liveness/identity summary
 * - GET /worlds                 JSON list of worlds
 * - GET /worlds/<id>/health     JSON per-world liveness summary
 * - GET /metrics                Prometheus text exposition format
 *
 * Admin endpoints (disabled unless an adminToken is configured; Bearer auth
 * accepts either the configured adminToken in constant time or an enabled
 * AccountService account token carrying the `admin` role):
 * - GET  /status                       JSON detailed status + sessions (Bearer auth)
 * - POST /admin/save                   Flush snapshot(s) (Bearer auth)
 * - POST /admin/save-all               Flush all worlds (Bearer auth)
 * - POST /admin/kick                   Kick a session by id or participant key (Bearer auth)
 * - POST /admin/config/reload          Hot-reload allowlisted runtime config (Bearer auth)
 * - GET  /worlds/<id>/status           Per-world detailed status (Bearer auth)
 * - POST /worlds/<id>/admin/save       Flush one world's snapshot (Bearer auth)
 * - POST /worlds/<id>/admin/kick       Kick a session in one world (Bearer auth)
 * - POST /worlds/<id>/admin/config/reload  Hot-reload one world's runtime config (Bearer auth)
 * - GET  /admin/audit                  Recent structured audit entries (Bearer auth)
 *
 * `/status` includes bounded bandwidth totals/per-session stats and the
 * current runtime config; `/metrics` includes outbound traffic counters.
 *
 * Admin account endpoints (when an AccountService is configured):
 * - GET    /admin/accounts             List public accounts (never token hashes)
 * - POST   /admin/accounts             Create account `{name, roles?}`, token returned once
 * - POST   /admin/accounts/<name>/rotate   Rotate token, new token returned once
 * - POST   /admin/accounts/<name>/disable  Disable account login
 * - POST   /admin/accounts/<name>/enable   Re-enable account login
 * - DELETE /admin/accounts/<name>      Delete an account
 *
 * Uses only node:http. Request bodies are capped and drained; the kick and
 * account-create endpoints interpret their (small JSON) body. Admin
 * credentials and account tokens are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { AuditLog, isAuditLogLike, type AuditInput } from "../core/audit.js";
import { createLogger, createScopedLogger, type Logger } from "../core/logger.js";
import type {
  SystemTimingSnapshot,
  TickTimingSummary,
} from "../core/observability.js";
import {
  AccountExistsError,
  AccountNotFoundError,
  AccountValidationError,
  type AccountService,
} from "./accounts.js";
import { TRANSFER_TICKET_MAX_LENGTH } from "../protocol/messages.js";
import type { WorldHost } from "./host.js";
import { hasAdminRole } from "./rbac.js";
import {
  RuntimeConfigError,
  parseRuntimeConfigEnv,
  validateRuntimeConfigPatch,
  type RuntimeConfigPatch,
} from "./runtime-config.js";
import { TransferError } from "./transfer.js";
import type { ManagedWorldStatus, WorldManager } from "./world-manager.js";

interface HostTimingSnapshot {
  systemTimings: SystemTimingSnapshot[];
  tickTiming: TickTimingSummary;
}

export interface OpsServerOptions {
  /** Single-world host. Exactly one of host or manager is required. */
  host?: WorldHost;
  /** Multi-world manager. Exactly one of host or manager is required. */
  manager?: WorldManager;
  /** TCP port; 0 asks the OS for an ephemeral port. Must be an integer in [0, 65535]. */
  port: number;
  /** Bind address (default "127.0.0.1"). */
  bindHost?: string;
  /** Bearer token enabling admin endpoints; absent or empty disables them. */
  adminToken?: string;
  /**
   * Shared internal secret enabling `/internal/transfers/*` shard handoff
   * endpoints; absent/empty disables them (404). Never logged.
   */
  internalToken?: string;
  /**
   * Optional account service enabling /admin/accounts management endpoints and
   * admin-role account bearer auth on admin routes (requires adminToken to be
   * configured; absent/empty adminToken still disables all admin routes).
   */
  accounts?: AccountService;
  /**
   * Optional shared structured audit log. Defaults to the host/manager audit
   * log when available, otherwise a bounded "audit"-scoped log on OpsServer's
   * logger.
   */
  audit?: AuditLog;
  /** Environment source for `POST /admin/config/reload {fromEnv:true}` (default process.env). */
  env?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** Optional uptime baseline (epoch ms); defaults to the time start() completes. */
  startedAt?: number;
}

export interface OpsServerAddress {
  host: string;
  port: number;
}

const DEFAULT_BIND_HOST = "127.0.0.1";
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_INTERNAL_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_KICK_REASON_LENGTH = 200;
const MAX_TRANSFER_TICKET_TTL_TICKS = 10_000_000;
const UTF8 = "utf8";

type BodyReadResult =
  | { kind: "ok"; body: Buffer }
  | { kind: "too_large" }
  | { kind: "aborted" };

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
  return new Promise((resolve) => {
    if (req.readableEnded) {
      resolve({ kind: "ok", body: Buffer.alloc(0) });
      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAborted);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const finish = (result: BodyReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, UTF8) : chunk;
      bytes += buffer.length;
      if (bytes > maxBytes) {
        chunks.length = 0;
        finish({ kind: "too_large" });
        // Keep consuming (and discarding) the rest of the body so the socket
        // does not stall; nothing is buffered.
        req.resume();
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish({ kind: "ok", body: Buffer.concat(chunks) });
    const onAborted = () => finish({ kind: "aborted" });
    const onClose = () => {
      if (!req.complete) finish({ kind: "aborted" });
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onAborted);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), UTF8);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", payload.length);
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end(payload);
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  text: string,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(text, UTF8);
  res.statusCode = status;
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", payload.length);
  res.end(payload);
}

function formatMetricValue(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

function escapeMetricLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatMetricLabels(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs.map(([name, value]) => `${name}="${escapeMetricLabel(value)}"`).join(",");
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}

function parsePathSegments(pathname: string): string[] | null {
  if (!pathname.startsWith("/")) return null;
  const rawSegments = pathname.slice(1).split("/");
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (decoded.includes("/")) return null;
    segments.push(decoded);
  }
  return segments;
}

type RouteMatch =
  | { name: "health"; method: "GET"; admin: false }
  | { name: "metrics"; method: "GET"; admin: false }
  | { name: "worlds"; method: "GET"; admin: false }
  | { name: "worldHealth"; method: "GET"; admin: false; worldId: string }
  | { name: "status"; method: "GET"; admin: true }
  | { name: "adminSave"; method: "POST"; admin: true }
  | { name: "adminSaveAll"; method: "POST"; admin: true }
  | { name: "adminKick"; method: "POST"; admin: true; worldId: undefined }
  | { name: "worldStatus"; method: "GET"; admin: true; worldId: string }
  | { name: "worldSave"; method: "POST"; admin: true; worldId: string }
  | { name: "worldKick"; method: "POST"; admin: true; worldId: string }
  | { name: "adminTransfer"; method: "POST"; admin: true; worldId: undefined }
  | { name: "worldTransfer"; method: "POST"; admin: true; worldId: string }
  | { name: "adminConfigReload"; method: "POST"; admin: true; worldId: undefined }
  | { name: "worldConfigReload"; method: "POST"; admin: true; worldId: string }
  | { name: "internalTransferHandoff"; method: "POST"; admin: false; internal: true }
  | { name: "internalTransferAbort"; method: "POST"; admin: false; internal: true }
  | { name: "audit"; method: "GET"; admin: true }
  | { name: "accounts"; methods: readonly ["GET", "POST"]; admin: true }
  | { name: "accountDelete"; method: "DELETE"; admin: true; accountName: string }
  | { name: "accountRotate"; method: "POST"; admin: true; accountName: string }
  | { name: "accountDisable"; method: "POST"; admin: true; accountName: string }
  | { name: "accountEnable"; method: "POST"; admin: true; accountName: string };

function matchRoute(segments: readonly string[]): RouteMatch | null {
  if (segments.length === 1) {
    switch (segments[0]) {
      case "health":
        return { name: "health", method: "GET", admin: false };
      case "metrics":
        return { name: "metrics", method: "GET", admin: false };
      case "worlds":
        return { name: "worlds", method: "GET", admin: false };
      case "status":
        return { name: "status", method: "GET", admin: true };
      default:
        return null;
    }
  }
  if (segments.length === 2 && segments[0] === "admin") {
    switch (segments[1]) {
      case "save":
        return { name: "adminSave", method: "POST", admin: true };
      case "save-all":
        return { name: "adminSaveAll", method: "POST", admin: true };
      case "kick":
        return { name: "adminKick", method: "POST", admin: true, worldId: undefined };
      case "transfer":
        return { name: "adminTransfer", method: "POST", admin: true, worldId: undefined };
      case "accounts":
        return { name: "accounts", methods: ["GET", "POST"], admin: true };
      case "audit":
        return { name: "audit", method: "GET", admin: true };
      default:
        return null;
    }
  }
  if (
    segments.length === 3 &&
    segments[0] === "admin" &&
    segments[1] === "config" &&
    segments[2] === "reload"
  ) {
    return { name: "adminConfigReload", method: "POST", admin: true, worldId: undefined };
  }
  if (segments.length === 3 && segments[0] === "admin" && segments[1] === "accounts") {
    const accountName = segments[2]!;
    if (accountName.length === 0) return null;
    return { name: "accountDelete", method: "DELETE", admin: true, accountName };
  }
  if (
    segments.length === 5 &&
    segments[0] === "worlds" &&
    segments[2] === "admin" &&
    segments[3] === "config" &&
    segments[4] === "reload"
  ) {
    const worldId = segments[1]!;
    if (worldId.length === 0) return null;
    return { name: "worldConfigReload", method: "POST", admin: true, worldId };
  }
  if (
    segments.length === 4 &&
    segments[0] === "admin" &&
    segments[1] === "accounts"
  ) {
    const accountName = segments[2]!;
    if (accountName.length === 0) return null;
    switch (segments[3]) {
      case "rotate":
        return { name: "accountRotate", method: "POST", admin: true, accountName };
      case "disable":
        return { name: "accountDisable", method: "POST", admin: true, accountName };
      case "enable":
        return { name: "accountEnable", method: "POST", admin: true, accountName };
      default:
        return null;
    }
  }
  if (segments.length === 3 && segments[0] === "worlds") {
    const worldId = segments[1]!;
    if (worldId.length === 0) return null;
    switch (segments[2]) {
      case "health":
        return { name: "worldHealth", method: "GET", admin: false, worldId };
      case "status":
        return { name: "worldStatus", method: "GET", admin: true, worldId };
      default:
        return null;
    }
  }
  if (segments.length === 4 && segments[0] === "worlds" && segments[2] === "admin") {
    const worldId = segments[1]!;
    if (worldId.length === 0) return null;
    switch (segments[3]) {
      case "save":
        return { name: "worldSave", method: "POST", admin: true, worldId };
      case "kick":
        return { name: "worldKick", method: "POST", admin: true, worldId };
      case "transfer":
        return { name: "worldTransfer", method: "POST", admin: true, worldId };
      default:
        return null;
    }
  }
  if (
    segments.length === 3 &&
    segments[0] === "internal" &&
    segments[1] === "transfers"
  ) {
    if (segments[2] === "handoff") {
      return { name: "internalTransferHandoff", method: "POST", admin: false, internal: true };
    }
    if (segments[2] === "abort") {
      return { name: "internalTransferAbort", method: "POST", admin: false, internal: true };
    }
  }
  return null;
}

function summarizeHost(host: WorldHost): Record<string, unknown> {
  return {
    worldId: host.worldId,
    gameId: host.gameId,
    running: host.running,
    tick: host.tick,
    tickRate: host.server.tickRate,
    sessions: host.server.listSessions().length,
    connections: host.server.connectionCount,
    saves: host.saves,
  };
}

function summarizeManagedStatus(status: ManagedWorldStatus): Record<string, unknown> {
  return {
    worldId: status.worldId,
    gameId: status.gameId,
    running: status.running,
    tick: status.tick,
    tickRate: status.tickRate,
    sessions: status.sessions,
    connections: status.connections,
    saves: status.saves,
  };
}

function summarizeSessions(host: WorldHost): Array<{
  sessionId: string;
  participantKey: string;
  entityId: number | null;
  connectedAtTick: number;
}> {
  return host.server.listSessions().map((session) => ({
    sessionId: session.sessionId,
    participantKey: session.participantKey,
    entityId: session.entityId,
    connectedAtTick: session.connectedAtTick,
  }));
}

function detailedWorldStatus(host: WorldHost): Record<string, unknown> {
  return {
    worldId: host.worldId,
    gameId: host.gameId,
    tick: host.tick,
    tickRate: host.server.tickRate,
    running: host.running,
    saves: host.saves,
    entities: host.server.world.entityCount(),
    connections: host.server.connectionCount,
    sessions: summarizeSessions(host),
  };
}

function hostTimingSnapshot(host: WorldHost): HostTimingSnapshot {
  const metrics = host.getMetrics();
  return {
    systemTimings: metrics.systemTimings,
    tickTiming: metrics.tickTiming,
  };
}

export class OpsServer {
  private readonly host: WorldHost | undefined;
  private readonly manager: WorldManager | undefined;
  private readonly port: number;
  private readonly bindHost: string;
  private readonly adminToken: string | undefined;
  private readonly internalToken: string | undefined;
  private readonly accounts: AccountService | undefined;
  private readonly audit: AuditLog;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly logger: Logger;
  private readonly configuredStartedAt: number | undefined;

  private server: Server | null = null;
  private starting = false;
  private startedAtMs: number | null = null;
  private closing: Promise<void> | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(options: OpsServerOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("OpsServer: options must be an object");
    }
    if (options.host === undefined && options.manager === undefined) {
      throw new Error("OpsServer: options.host or options.manager is required");
    }
    if (options.host !== undefined && options.manager !== undefined) {
      throw new Error("OpsServer: options.host and options.manager are mutually exclusive");
    }
    if (options.host !== undefined) {
      if (options.host === null || typeof options.host !== "object") {
        throw new Error("OpsServer: options.host must be a WorldHost");
      }
    }
    if (options.manager !== undefined) {
      if (
        options.manager === null ||
        typeof options.manager !== "object" ||
        typeof (options.manager as WorldManager).get !== "function" ||
        typeof (options.manager as WorldManager).list !== "function" ||
        typeof (options.manager as WorldManager).status !== "function" ||
        typeof (options.manager as WorldManager).saveAll !== "function"
      ) {
        throw new Error("OpsServer: options.manager must be a WorldManager");
      }
    }
    if (
      typeof options.port !== "number" ||
      !Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535
    ) {
      throw new Error(
        `OpsServer: port must be an integer in [0, 65535], got ${String(options.port)}`,
      );
    }
    const bindHost = options.bindHost ?? DEFAULT_BIND_HOST;
    if (typeof bindHost !== "string" || bindHost.length === 0) {
      throw new Error("OpsServer: bindHost must be a non-empty string");
    }
    if (options.adminToken !== undefined && typeof options.adminToken !== "string") {
      throw new Error("OpsServer: adminToken must be a string when provided");
    }
    if (options.internalToken !== undefined && typeof options.internalToken !== "string") {
      throw new Error("OpsServer: internalToken must be a string when provided");
    }
    if (options.accounts !== undefined) {
      const candidate = options.accounts as AccountService | null;
      if (
        candidate === null ||
        typeof candidate !== "object" ||
        typeof candidate.listAccounts !== "function" ||
        typeof candidate.createAccount !== "function" ||
        typeof candidate.rotateToken !== "function" ||
        typeof candidate.verifyToken !== "function" ||
        typeof candidate.setDisabled !== "function" ||
        typeof candidate.deleteAccount !== "function"
      ) {
        throw new Error("OpsServer: accounts must be an AccountService when provided");
      }
    }
    if (
      options.startedAt !== undefined &&
      (typeof options.startedAt !== "number" || !Number.isFinite(options.startedAt))
    ) {
      throw new Error("OpsServer: startedAt must be a finite number when provided");
    }
    if (options.audit !== undefined && !isAuditLogLike(options.audit)) {
      throw new Error("OpsServer: audit must be an AuditLog when provided");
    }

    this.host = options.host;
    this.manager = options.manager;
    this.port = options.port;
    this.bindHost = bindHost;
    this.adminToken =
      options.adminToken !== undefined && options.adminToken.length > 0
        ? options.adminToken
        : undefined;
    this.internalToken =
      options.internalToken !== undefined && options.internalToken.length > 0
        ? options.internalToken
        : undefined;
    this.accounts = options.accounts;
    if (options.env !== undefined && (options.env === null || typeof options.env !== "object")) {
      throw new Error("OpsServer: env must be an object when provided");
    }
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? createLogger("ops-server");
    const hostAudit = options.host?.auditLog;
    const managerAudit = options.manager?.auditLog;
    if (options.audit !== undefined) {
      this.audit = options.audit;
    } else if (isAuditLogLike(hostAudit)) {
      this.audit = hostAudit;
    } else if (isAuditLogLike(managerAudit)) {
      this.audit = managerAudit;
    } else {
      this.audit = new AuditLog({ logger: createScopedLogger("audit", this.logger) });
    }
    this.configuredStartedAt = options.startedAt;
  }

  /** Begin listening. Resolves with the bound address (port 0 -> actual port). */
  async start(): Promise<OpsServerAddress> {
    if (this.server !== null || this.starting) {
      throw new Error("OpsServer: already started");
    }
    this.starting = true;
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });

    server.on("connection", (socket: Socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
    server.on("clientError", (_err, socket) => {
      try {
        if (socket.writable) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } else {
          socket.destroy();
        }
      } catch {
        socket.destroy();
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          server.off("listening", onListening);
          server.off("error", onError);
        };
        const onListening = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        server.once("listening", onListening);
        server.once("error", onError);
        server.listen({ port: this.port, host: this.bindHost });
      });
    } catch (err) {
      this.starting = false;
      this.sockets.clear();
      try {
        server.close();
      } catch {
        // best effort
      }
      throw err;
    }

    this.starting = false;
    this.server = server;
    this.startedAtMs = this.configuredStartedAt ?? Date.now();
    server.on("error", (err: Error) => {
      this.logger.error("ops server error", { error: err.message });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      this.server = null;
      this.startedAtMs = null;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      throw new Error("OpsServer: server did not report a TCP address");
    }
    return { host: addr.address, port: addr.port };
  }

  /** Stop accepting requests, destroy any connections and wait for shutdown. */
  close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    const server = this.server;
    if (server === null) return Promise.resolve();
    this.server = null;
    this.startedAtMs = null;

    const closing = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => done());
      } catch {
        done();
      }
      for (const socket of this.sockets) {
        try {
          socket.destroy();
        } catch {
          // best effort
        }
      }
      this.sockets.clear();
      try {
        server.closeAllConnections();
      } catch {
        // best effort
      }
    });

    this.closing = closing;
    void closing.then(() => {
      if (this.closing === closing) {
        this.closing = null;
      }
    });
    return closing;
  }

  /** Bound address, or null when not listening. */
  address(): OpsServerAddress | null {
    const server = this.server;
    if (server === null) return null;
    const addr = server.address();
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

  // ---------------------------------------------------------------------------
  // HTTP handling
  // ---------------------------------------------------------------------------

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    void this.dispatch(req, res).catch((err: unknown) => {
      this.logger.error("ops request failed", {
        method: req.method ?? "",
        error: describeError(err),
      });
      try {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error" });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      } catch {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    });
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let pathname: string;
    let searchParams: URLSearchParams;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      pathname = url.pathname;
      searchParams = url.searchParams;
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    const segments = parsePathSegments(pathname);
    const route = segments !== null ? matchRoute(segments) : null;
    const isInternal = route !== null && "internal" in route && route.internal === true;
    const maxBodyBytes = isInternal ? MAX_INTERNAL_REQUEST_BODY_BYTES : MAX_REQUEST_BODY_BYTES;
    const bodyResult = await readRequestBody(req, maxBodyBytes);
    if (bodyResult.kind === "aborted") return;
    if (bodyResult.kind === "too_large") {
      sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
      return;
    }
    const rawBody = bodyResult.body;

    if (segments === null) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (route === null) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    const method = req.method ?? "";
    const allowedMethods: readonly string[] =
      "methods" in route ? route.methods : [route.method];
    if (!allowedMethods.includes(method)) {
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: allowedMethods.join(", ") });
      return;
    }
    if (route.admin && !this.authorizeAdmin(req, res, pathname)) return;
    if (isInternal && !this.authorizeInternal(req, res, pathname)) return;

    switch (route.name) {
      case "health":
        this.handleHealth(res);
        return;
      case "metrics":
        sendText(res, 200, "text/plain; version=0.0.4; charset=utf-8", this.renderMetrics());
        return;
      case "worlds":
        this.handleWorldsList(res);
        return;
      case "worldHealth":
        this.handleWorldHealth(res, route.worldId);
        return;
      case "status":
        this.handleStatus(res);
        return;
      case "audit":
        this.handleAudit(res, searchParams);
        return;
      case "adminSave":
        await this.handleManualSave(res);
        return;
      case "adminSaveAll":
        await this.handleSaveAll(res);
        return;
      case "worldStatus":
        this.handleWorldStatus(res, route.worldId);
        return;
      case "worldSave":
        await this.handleWorldSave(res, route.worldId);
        return;
      case "adminKick":
        this.handleKick(res, rawBody, route.worldId);
        return;
      case "worldKick":
        this.handleKick(res, rawBody, route.worldId);
        return;
      case "adminTransfer":
        await this.handleAdminTransfer(res, rawBody, route.worldId);
        return;
      case "worldTransfer":
        await this.handleAdminTransfer(res, rawBody, route.worldId);
        return;
      case "adminConfigReload":
      case "worldConfigReload":
        this.handleConfigReload(res, rawBody, route.worldId);
        return;
      case "internalTransferHandoff":
        await this.handleInternalTransferHandoff(res, rawBody);
        return;
      case "internalTransferAbort":
        this.handleInternalTransferAbort(res, rawBody);
        return;
      case "accounts":
        if (method === "GET") {
          this.handleAccountsList(res);
        } else {
          await this.handleAccountCreate(res, rawBody);
        }
        return;
      case "accountRotate":
        await this.handleAccountRotate(res, route.accountName);
        return;
      case "accountDisable":
        await this.handleAccountSetDisabled(res, route.accountName, true);
        return;
      case "accountEnable":
        await this.handleAccountSetDisabled(res, route.accountName, false);
        return;
      case "accountDelete":
        await this.handleAccountDelete(res, route.accountName);
        return;
    }
  }

  private resolveHost(worldId: string): WorldHost | undefined {
    if (this.manager !== undefined) return this.manager.get(worldId);
    const host = this.host;
    if (host === undefined) return undefined;
    return host.worldId === worldId ? host : undefined;
  }

  private handleHealth(res: ServerResponse): void {
    if (this.manager !== undefined) {
      const statuses = this.manager.status();
      const worlds = statuses.map(summarizeManagedStatus);
      let sessions = 0;
      let connections = 0;
      let saves = 0;
      for (const status of statuses) {
        sessions += status.sessions;
        connections += status.connections;
        saves += status.saves;
      }
      sendJson(res, 200, {
        ok: true,
        status: "ok",
        multiWorld: true,
        worlds,
        totals: {
          worlds: worlds.length,
          sessions,
          connections,
          saves,
        },
      });
      return;
    }
    const host = this.host!;
    sendJson(res, 200, {
      ok: true,
      status: "ok",
      worldId: host.worldId,
      gameId: host.gameId,
      tick: host.tick,
      tickRate: host.server.tickRate,
      running: host.running,
      sessions: host.server.listSessions().length,
      connections: host.server.connectionCount,
      saves: host.saves,
    });
  }

  private handleWorldsList(res: ServerResponse): void {
    const worlds =
      this.manager !== undefined
        ? this.manager.status().map(summarizeManagedStatus)
        : [summarizeHost(this.host!)];
    sendJson(res, 200, { worlds });
  }

  private handleWorldHealth(res: ServerResponse, worldId: string): void {
    const host = this.resolveHost(worldId);
    if (host === undefined) {
      sendJson(res, 404, { error: "unknown_world" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      status: "ok",
      ...summarizeHost(host),
    });
  }

  private handleStatus(res: ServerResponse): void {
    const startedAt = this.startedAtMs ?? Date.now();
    const uptimeMs = Math.max(0, Date.now() - startedAt);
    if (this.manager !== undefined) {
      const timings: Record<string, HostTimingSnapshot> = {};
      for (const host of this.manager.list()) {
        timings[host.worldId] = hostTimingSnapshot(host);
      }
      const saveStatus: Record<string, unknown> = {};
      for (const host of this.manager.list()) {
        saveStatus[host.worldId] = host.getSaveStatus();
      }
      const bandwidth: Record<string, unknown> = {};
      const runtimeConfig: Record<string, unknown> = {};
      for (const host of this.manager.list()) {
        bandwidth[host.worldId] = host.server.getBandwidthStats();
        runtimeConfig[host.worldId] = host.server.getRuntimeConfig();
      }
      sendJson(res, 200, {
        multiWorld: true,
        startedAt,
        uptimeMs,
        worlds: this.manager.list().map(detailedWorldStatus),
        timings,
        saveStatus,
        bandwidth,
        runtimeConfig,
      });
      return;
    }
    const host = this.host!;
    const timing = hostTimingSnapshot(host);
    const saveStatus = host.getSaveStatus();
    sendJson(res, 200, {
      worldId: host.worldId,
      gameId: host.gameId,
      tick: host.tick,
      tickRate: host.server.tickRate,
      running: host.running,
      uptimeMs,
      startedAt,
      ...saveStatus,
      saveStatus,
      entities: host.server.world.entityCount(),
      connections: host.server.connectionCount,
      sessions: summarizeSessions(host),
      systemTimings: timing.systemTimings,
      tickTiming: timing.tickTiming,
      bandwidth: host.server.getBandwidthStats(),
      runtimeConfig: host.server.getRuntimeConfig(),
    });
  }

  private handleWorldStatus(res: ServerResponse, worldId: string): void {
    const host = this.resolveHost(worldId);
    if (host === undefined) {
      sendJson(res, 404, { error: "unknown_world" });
      return;
    }
    sendJson(res, 200, detailedWorldStatus(host));
  }

  private authorizeAdmin(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    if (this.adminToken === undefined) {
      this.recordAudit({
        actor: "anonymous",
        action: "admin.auth",
        outcome: "failure",
        details: { method: req.method ?? "", path: pathname, reason: "admin_disabled" },
      });
      sendJson(res, 503, { error: "admin_disabled" });
      return false;
    }
    const bearer = this.parseBearerToken(req.headers.authorization);
    if (bearer !== undefined) {
      if (this.matchesAdminToken(bearer, this.adminToken)) return true;
      if (this.accounts !== undefined) {
        const account = this.accounts.verifyToken(bearer);
        if (account !== null) {
          if (hasAdminRole(account.roles)) return true;
          this.recordAudit({
            actor: "anonymous",
            action: "admin.auth",
            outcome: "failure",
            details: { method: req.method ?? "", path: pathname, reason: "forbidden" },
          });
          sendJson(res, 403, { error: "forbidden" });
          return false;
        }
      }
    }
    this.recordAudit({
      actor: "anonymous",
      action: "admin.auth",
      outcome: "failure",
      details: { method: req.method ?? "", path: pathname, reason: "unauthorized" },
    });
    sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    return false;
  }

  private authorizeInternal(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): boolean {
    if (this.internalToken === undefined) {
      sendJson(res, 404, { error: "not_found" });
      return false;
    }
    const bearer = this.parseBearerToken(req.headers.authorization);
    if (bearer !== undefined && this.matchesAdminToken(bearer, this.internalToken)) {
      return true;
    }
    this.recordAudit({
      actor: "internal",
      action: "internal.auth",
      outcome: "failure",
      details: { method: req.method ?? "", path: pathname, reason: "unauthorized" },
    });
    sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    return false;
  }

  private transferErrorStatus(code: string): number {
    switch (code) {
      case "unknown_world":
      case "participant_not_found":
        return 404;
      case "destination_conflict":
      case "incompatible_game":
      case "incompatible_components":
      case "transfer_in_progress":
      case "source_changed":
        return 409;
      case "target_unavailable":
      case "invalid_response":
        return 502;
      case "transfer_capacity":
      case "not_configured":
        return 503;
      default:
        return 400;
    }
  }

  private async handleAdminTransfer(
    res: ServerResponse,
    rawBody: Buffer,
    pathWorldId: string | undefined,
  ): Promise<void> {
    const fail = (
      status: number,
      error: string,
      extra: Record<string, unknown> = {},
      worldId?: string,
      message?: string,
    ): void => {
      this.recordAudit({
        actor: "admin",
        action: "admin.transfer",
        outcome: "failure",
        ...(worldId !== undefined ? { worldId } : {}),
        details: { error, ...extra },
      });
      sendJson(res, status, {
        error,
        ...(message !== undefined ? { message } : {}),
      });
    };

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString(UTF8));
    } catch {
      fail(400, "invalid_json");
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(400, "invalid_json");
      return;
    }
    const body = parsed as Record<string, unknown>;
    const participantKey = body.participantKey;
    if (
      typeof participantKey !== "string" ||
      participantKey.length === 0 ||
      participantKey.length > 128 ||
      /[\u0000-\u001f]/.test(participantKey)
    ) {
      fail(400, "invalid_request", {}, undefined, "participantKey must be a valid participant key");
      return;
    }
    const targetWorldId = body.targetWorldId;
    if (typeof targetWorldId !== "string" || targetWorldId.length === 0) {
      fail(400, "invalid_request", {}, undefined, "targetWorldId must be a non-empty string");
      return;
    }
    let ttlTicks: number | undefined;
    if (body.ttlTicks !== undefined) {
      if (
        typeof body.ttlTicks !== "number" ||
        !Number.isInteger(body.ttlTicks) ||
        body.ttlTicks < 1 ||
        body.ttlTicks > MAX_TRANSFER_TICKET_TTL_TICKS
      ) {
        fail(400, "invalid_request", {}, undefined, "ttlTicks must be a positive integer");
        return;
      }
      ttlTicks = body.ttlTicks;
    }

    let sourceWorldId: string;
    if (this.manager !== undefined) {
      if (pathWorldId !== undefined) {
        if (body.worldId !== undefined && body.worldId !== pathWorldId) {
          fail(404, "unknown_world", { requestedWorldId: pathWorldId }, pathWorldId);
          return;
        }
        sourceWorldId = pathWorldId;
      } else {
        if (typeof body.worldId !== "string" || body.worldId.length === 0) {
          fail(400, "unknown_world");
          return;
        }
        sourceWorldId = body.worldId;
      }
      if (this.manager.get(sourceWorldId) === undefined) {
        fail(404, "unknown_world", { sourceWorldId }, sourceWorldId);
        return;
      }
    } else {
      const host = this.host!;
      if (pathWorldId !== undefined && pathWorldId !== host.worldId) {
        fail(404, "unknown_world", { sourceWorldId: pathWorldId }, pathWorldId);
        return;
      }
      if (body.worldId !== undefined && body.worldId !== host.worldId) {
        fail(404, "unknown_world", { sourceWorldId: String(body.worldId) }, host.worldId);
        return;
      }
      sourceWorldId = host.worldId;
    }

    try {
      const options = ttlTicks !== undefined ? { ttlTicks } : {};
      const receipt =
        this.manager !== undefined
          ? await this.manager.requestParticipantTransfer(
              sourceWorldId,
              participantKey,
              targetWorldId,
              options,
            )
          : await this.host!.requestParticipantTransfer(participantKey, targetWorldId, options);
      this.recordAudit({
        actor: "admin",
        action: "admin.transfer",
        outcome: "success",
        worldId: sourceWorldId,
        target: targetWorldId,
        details: {
          sourceWorldId,
          targetWorldId,
          participantKey,
          delivered: receipt.delivered,
          entityTransferred: receipt.entityTransferred,
          expiresAtTick: receipt.expiresAtTick,
          transferDigest: receipt.ticketFingerprint,
          ...(receipt.endpoint !== undefined ? { endpoint: receipt.endpoint } : {}),
        },
      });
      sendJson(res, 200, {
        ok: true,
        sourceWorldId,
        targetWorldId,
        participantKey,
        ticketFingerprint: receipt.ticketFingerprint,
        expiresAtTick: receipt.expiresAtTick,
        delivered: receipt.delivered,
        entityTransferred: receipt.entityTransferred,
        ...(receipt.endpoint !== undefined ? { endpoint: receipt.endpoint } : {}),
      });
    } catch (err) {
      if (err instanceof TransferError) {
        fail(
          this.transferErrorStatus(err.code),
          err.code,
          { sourceWorldId, targetWorldId, participantKey },
          sourceWorldId,
          err.message,
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("admin transfer failed", {
        sourceWorldId,
        targetWorldId,
        error: describeError(err),
      });
      fail(
        500,
        "transfer_failed",
        { sourceWorldId, targetWorldId, participantKey },
        sourceWorldId,
        message,
      );
    }
  }

  private handleConfigReload(
    res: ServerResponse,
    rawBody: Buffer,
    pathWorldId: string | undefined,
  ): void {
    const fail = (
      status: number,
      error: string,
      extra: Record<string, unknown> = {},
      worldId?: string,
      message?: string,
    ): void => {
      this.recordAudit({
        actor: "admin",
        action: "admin.config.reload",
        outcome: "failure",
        ...(worldId !== undefined ? { worldId, target: worldId } : {}),
        details: { error, ...extra },
      });
      sendJson(res, status, {
        error,
        ...(message !== undefined ? { message } : {}),
      });
    };

    const rawText = rawBody.toString(UTF8).trim();
    let parsed: unknown = {};
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        fail(400, "invalid_json");
        return;
      }
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(400, "invalid_json");
      return;
    }
    const body = parsed as Record<string, unknown>;
    const allowedKeys = new Set<string>([
      "fromEnv",
      "worldId",
      "slowTickMs",
      "slowTickCooldownMs",
      "slowTickTopSystems",
      "viewRadius",
      "maxCommandsPerTick",
      "maxMessagesPerTick",
    ]);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        fail(400, "invalid_request", {}, undefined, `unexpected field "${key}"`);
        return;
      }
    }
    let worldIdHint: string | undefined = pathWorldId;
    if (body.worldId !== undefined) {
      if (typeof body.worldId !== "string" || body.worldId.length === 0) {
        fail(400, "invalid_request", {}, worldIdHint, "worldId must be a non-empty string");
        return;
      }
      if (pathWorldId !== undefined && body.worldId !== pathWorldId) {
        fail(404, "unknown_world", { requestedWorldId: pathWorldId }, pathWorldId);
        return;
      }
      worldIdHint = body.worldId;
    }
    if (body.fromEnv !== undefined && typeof body.fromEnv !== "boolean") {
      fail(400, "invalid_request", {}, worldIdHint, "fromEnv must be a boolean");
      return;
    }
    const overrides: Record<string, unknown> = {};
    for (const key of [
      "slowTickMs",
      "slowTickCooldownMs",
      "slowTickTopSystems",
      "viewRadius",
      "maxCommandsPerTick",
      "maxMessagesPerTick",
    ]) {
      if (body[key] !== undefined) overrides[key] = body[key];
    }
    const hasOverrides = Object.keys(overrides).length > 0;
    const fromEnv = body.fromEnv === undefined ? !hasOverrides : body.fromEnv === true;

    let validated: RuntimeConfigPatch;
    try {
      const envPatch = fromEnv ? parseRuntimeConfigEnv(this.env) : {};
      validated = validateRuntimeConfigPatch({ ...envPatch, ...overrides });
    } catch (err) {
      const message = err instanceof RuntimeConfigError ? err.message : String(err);
      fail(400, "invalid_request", {}, worldIdHint, message);
      return;
    }

    let targets: WorldHost[];
    let explicitWorldId: string | undefined;
    if (pathWorldId !== undefined) {
      const host = this.resolveHost(pathWorldId);
      if (host === undefined) {
        fail(404, "unknown_world", {}, pathWorldId);
        return;
      }
      targets = [host];
      explicitWorldId = host.worldId;
    } else if (this.manager !== undefined) {
      if (body.worldId !== undefined) {
        const host = this.resolveHost(body.worldId as string);
        if (host === undefined) {
          fail(404, "unknown_world", {}, body.worldId as string);
          return;
        }
        targets = [host];
        explicitWorldId = host.worldId;
      } else {
        targets = this.manager.list();
      }
    } else {
      const host = this.host!;
      if (body.worldId !== undefined && body.worldId !== host.worldId) {
        fail(404, "unknown_world", {}, String(body.worldId));
        return;
      }
      targets = [host];
      explicitWorldId = host.worldId;
    }

    let worlds: Array<{ worldId: string; config: ReturnType<WorldHost["reloadConfig"]> }>;
    try {
      worlds = targets.map((host) => ({
        worldId: host.worldId,
        config: host.reloadConfig(validated),
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("runtime config reload failed", { error: describeError(err) });
      fail(500, "config_reload_failed", {}, explicitWorldId, message);
      return;
    }

    this.recordAudit({
      actor: "admin",
      action: "admin.config.reload",
      outcome: "success",
      ...(explicitWorldId !== undefined
        ? { worldId: explicitWorldId, target: explicitWorldId }
        : {}),
      details: {
        ...(explicitWorldId === undefined ? { multiWorld: true } : {}),
        worldIds: worlds.map((entry) => entry.worldId),
        fromEnv,
        changed: Object.keys(validated),
      },
    });
    if (explicitWorldId !== undefined) {
      sendJson(res, 200, {
        ok: true,
        worldId: explicitWorldId,
        config: worlds[0]!.config,
      });
      return;
    }
    sendJson(res, 200, { ok: true, multiWorld: true, worlds });
  }

  private async handleInternalTransferHandoff(
    res: ServerResponse,
    rawBody: Buffer,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString(UTF8));
    } catch {
      sendJson(res, 400, { error: "invalid_payload", message: "invalid JSON body" });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "invalid_payload", message: "body must be a JSON object" });
      return;
    }
    const body = parsed as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== "payload" && key !== "ttlTicks") {
        sendJson(res, 400, { error: "invalid_payload", message: `unexpected field "${key}"` });
        return;
      }
    }
    const payload = body.payload;
    let targetWorldId: string | undefined;
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      const candidate = (payload as Record<string, unknown>).targetWorldId;
      if (typeof candidate === "string" && candidate.length > 0) targetWorldId = candidate;
    }
    if (targetWorldId === undefined) {
      sendJson(res, 400, { error: "invalid_payload", message: "payload.targetWorldId is required" });
      return;
    }
    let ttlTicks: number | undefined;
    if (body.ttlTicks !== undefined) {
      if (
        typeof body.ttlTicks !== "number" ||
        !Number.isInteger(body.ttlTicks) ||
        body.ttlTicks < 1 ||
        body.ttlTicks > MAX_TRANSFER_TICKET_TTL_TICKS
      ) {
        sendJson(res, 400, { error: "invalid_payload", message: "ttlTicks must be a positive integer" });
        return;
      }
      ttlTicks = body.ttlTicks;
    }
    const host = this.resolveHost(targetWorldId);
    if (host === undefined) {
      sendJson(res, 404, { error: "unknown_world", message: "target world is not hosted here" });
      return;
    }
    try {
      const result = host.server.importParticipantTransfer(
        payload,
        ttlTicks !== undefined ? { ttlTicks } : {},
      );
      sendJson(res, 200, {
        ok: true,
        ticket: result.ticket,
        expiresAtTick: result.expiresAtTick,
      });
    } catch (err) {
      if (err instanceof TransferError) {
        sendJson(res, this.transferErrorStatus(err.code), {
          error: err.code,
          message: err.message,
        });
        return;
      }
      this.logger.error("internal transfer handoff failed", {
        worldId: targetWorldId,
        error: describeError(err),
      });
      sendJson(res, 500, { error: "internal_error" });
    }
  }

  private handleInternalTransferAbort(res: ServerResponse, rawBody: Buffer): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString(UTF8));
    } catch {
      sendJson(res, 400, { error: "invalid_payload" });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "invalid_payload" });
      return;
    }
    const body = parsed as Record<string, unknown>;
    const worldId = body.worldId;
    const ticket = body.ticket;
    if (
      typeof worldId !== "string" ||
      worldId.length === 0 ||
      typeof ticket !== "string" ||
      ticket.length === 0 ||
      ticket.length > TRANSFER_TICKET_MAX_LENGTH
    ) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }
    const host = this.resolveHost(worldId);
    if (host === undefined) {
      sendJson(res, 404, { error: "unknown_world" });
      return;
    }
    const aborted = host.server.abortParticipantTransfer(ticket);
    sendJson(res, 200, { ok: true, aborted });
  }

  private recordAudit(input: AuditInput): void {
    try {
      this.audit.record(input);
    } catch (error) {
      this.logger.error("audit record failed", {
        action: input.action,
        error: describeError(error),
      });
    }
  }

  private handleAudit(res: ServerResponse, searchParams: URLSearchParams): void {
    const rawLimit = searchParams.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null) {
      if (!/^[1-9][0-9]*$/.test(rawLimit)) {
        sendJson(res, 400, {
          error: "invalid_request",
          message: "limit must be a positive integer",
        });
        return;
      }
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        sendJson(res, 400, {
          error: "invalid_request",
          message: "limit must be a positive integer",
        });
        return;
      }
      limit = parsed;
    }
    let entries;
    try {
      entries = limit === undefined ? this.audit.recent() : this.audit.recent(limit);
    } catch {
      sendJson(res, 400, {
        error: "invalid_request",
        message: "limit must be a positive integer",
      });
      return;
    }
    sendJson(res, 200, {
      entries,
      capacity: this.audit.capacity,
      size: this.audit.size,
      total: this.audit.total,
    });
  }

  private parseBearerToken(header: string | string[] | undefined): string | undefined {
    if (typeof header !== "string") return undefined;
    const space = header.indexOf(" ");
    if (space <= 0) return undefined;
    const scheme = header.slice(0, space);
    if (scheme.toLowerCase() !== "bearer") return undefined;
    const provided = header.slice(space + 1);
    if (provided.length === 0) return undefined;
    return provided;
  }

  private matchesAdminToken(provided: string, expectedToken: string): boolean {
    // Hash both sides so the comparison is constant-time regardless of length.
    const expectedDigest = createHash("sha256").update(expectedToken, UTF8).digest();
    const providedDigest = createHash("sha256").update(provided, UTF8).digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }

  private async handleManualSave(res: ServerResponse): Promise<void> {
    if (this.manager !== undefined) {
      await this.saveAllWorlds(res, "admin.save");
      return;
    }
    const host = this.host!;
    try {
      await host.saveNow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("manual save failed", {
        worldId: host.worldId,
        error: describeError(err),
      });
      this.recordAudit({
        actor: "admin",
        action: "admin.save",
        outcome: "error",
        worldId: host.worldId,
        target: host.worldId,
        details: { error: "save_failed" },
      });
      sendJson(res, 500, { ok: false, error: "save_failed", message });
      return;
    }
    this.recordAudit({
      actor: "admin",
      action: "admin.save",
      outcome: "success",
      worldId: host.worldId,
      target: host.worldId,
      details: {
        persisted: host.store !== undefined,
        tick: host.tick,
        saves: host.saves,
      },
    });
    sendJson(res, 200, {
      ok: true,
      persisted: host.store !== undefined,
      tick: host.tick,
      saves: host.saves,
    });
  }

  private async handleSaveAll(res: ServerResponse): Promise<void> {
    if (this.manager !== undefined) {
      await this.saveAllWorlds(res, "admin.save-all");
      return;
    }
    const host = this.host!;
    try {
      await host.saveNow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("manual save failed", {
        worldId: host.worldId,
        error: describeError(err),
      });
      this.recordAudit({
        actor: "admin",
        action: "admin.save-all",
        outcome: "error",
        worldId: host.worldId,
        target: host.worldId,
        details: { error: "save_failed" },
      });
      sendJson(res, 500, { ok: false, error: "save_failed", message });
      return;
    }
    this.recordAudit({
      actor: "admin",
      action: "admin.save-all",
      outcome: "success",
      worldId: host.worldId,
      target: host.worldId,
      details: {
        worlds: [
          {
            worldId: host.worldId,
            tick: host.tick,
            saves: host.saves,
          },
        ],
      },
    });
    sendJson(res, 200, {
      ok: true,
      multiWorld: false,
      worlds: [
        {
          worldId: host.worldId,
          tick: host.tick,
          saves: host.saves,
        },
      ],
    });
  }

  private async saveAllWorlds(res: ServerResponse, action: string): Promise<void> {
    const manager = this.manager!;
    try {
      await manager.saveAll();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("manual save failed", {
        multiWorld: true,
        error: describeError(err),
      });
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "error",
        details: { multiWorld: true, error: "save_failed" },
      });
      sendJson(res, 500, { ok: false, error: "save_failed", message });
      return;
    }
    const worlds = manager.list().map((host) => ({
      worldId: host.worldId,
      tick: host.tick,
      saves: host.saves,
    }));
    this.recordAudit({
      actor: "admin",
      action,
      outcome: "success",
      details: { multiWorld: true, worlds },
    });
    sendJson(res, 200, {
      ok: true,
      multiWorld: true,
      worlds,
    });
  }

  private async handleWorldSave(res: ServerResponse, worldId: string): Promise<void> {
    const host = this.resolveHost(worldId);
    if (host === undefined) {
      this.recordAudit({
        actor: "admin",
        action: "admin.save",
        outcome: "failure",
        worldId,
        target: worldId,
        details: { error: "unknown_world" },
      });
      sendJson(res, 404, { error: "unknown_world" });
      return;
    }
    try {
      await host.saveNow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("manual save failed", {
        worldId: host.worldId,
        error: describeError(err),
      });
      this.recordAudit({
        actor: "admin",
        action: "admin.save",
        outcome: "error",
        worldId: host.worldId,
        target: host.worldId,
        details: { error: "save_failed" },
      });
      sendJson(res, 500, { ok: false, error: "save_failed", message });
      return;
    }
    this.recordAudit({
      actor: "admin",
      action: "admin.save",
      outcome: "success",
      worldId: host.worldId,
      target: host.worldId,
      details: {
        persisted: host.store !== undefined,
        tick: host.tick,
        saves: host.saves,
      },
    });
    sendJson(res, 200, {
      ok: true,
      persisted: host.store !== undefined,
      tick: host.tick,
      saves: host.saves,
    });
  }

  private handleKick(
    res: ServerResponse,
    rawBody: Buffer,
    pathWorldId: string | undefined,
  ): void {
    const fail = (status: number, error: string, extra?: Record<string, unknown>): void => {
      this.recordAudit({
        actor: "admin",
        action: "admin.kick",
        outcome: "failure",
        ...(pathWorldId !== undefined ? { worldId: pathWorldId } : {}),
        details: { error, ...(extra ?? {}) },
      });
      sendJson(res, status, { error });
    };

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString(UTF8));
    } catch {
      fail(400, "invalid_json");
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(400, "invalid_json");
      return;
    }
    const body = parsed as Record<string, unknown>;

    let sessionId: string | undefined;
    if (body.sessionId !== undefined) {
      if (typeof body.sessionId !== "string" || body.sessionId.length === 0) {
        fail(400, "invalid_request");
        return;
      }
      sessionId = body.sessionId;
    }
    let participantKey: string | undefined;
    if (body.participantKey !== undefined) {
      if (typeof body.participantKey !== "string" || body.participantKey.length === 0) {
        fail(400, "invalid_request");
        return;
      }
      participantKey = body.participantKey;
    }
    if (sessionId === undefined && participantKey === undefined) {
      fail(400, "invalid_request");
      return;
    }
    let reason: string | undefined;
    if (body.reason !== undefined) {
      if (typeof body.reason !== "string" || body.reason.length > MAX_KICK_REASON_LENGTH) {
        fail(400, "invalid_request");
        return;
      }
      reason = body.reason;
    }

    let requestedWorldId: string | undefined;
    if (body.worldId !== undefined) {
      if (typeof body.worldId !== "string") {
        if (this.manager !== undefined) {
          fail(400, "unknown_world");
        } else {
          fail(400, "invalid_request");
        }
        return;
      }
      requestedWorldId = body.worldId;
    }

    let host: WorldHost | undefined;
    if (pathWorldId !== undefined) {
      if (requestedWorldId !== undefined && requestedWorldId !== pathWorldId) {
        fail(404, "unknown_world", { requestedWorldId });
        return;
      }
      host = this.resolveHost(pathWorldId);
    } else if (this.manager !== undefined) {
      if (requestedWorldId === undefined || requestedWorldId.length === 0) {
        fail(400, "unknown_world");
        return;
      }
      host = this.manager.get(requestedWorldId);
    } else {
      const singleHost = this.host!;
      if (requestedWorldId !== undefined && requestedWorldId !== singleHost.worldId) {
        fail(404, "unknown_world", { requestedWorldId });
        return;
      }
      host = singleHost;
    }
    if (host === undefined) {
      fail(404, "unknown_world", requestedWorldId !== undefined ? { requestedWorldId } : undefined);
      return;
    }

    const sessions = host.server.listSessions();
    const target =
      participantKey !== undefined
        ? sessions.find((session) => session.participantKey === participantKey)
        : sessions.find((session) => session.sessionId === sessionId);
    if (target === undefined) {
      fail(404, "session_not_found", {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(participantKey !== undefined ? { participantKey } : {}),
      });
      return;
    }

    const kicked =
      participantKey !== undefined
        ? host.server.kickParticipant(participantKey, reason)
        : host.server.kickSession(sessionId!, reason);
    if (!kicked) {
      fail(404, "session_not_found", {
        worldId: host.worldId,
        sessionId: target.sessionId,
        participantKey: target.participantKey,
      });
      return;
    }
    this.recordAudit({
      actor: "admin",
      action: "admin.kick",
      outcome: "success",
      worldId: host.worldId,
      target: target.participantKey,
      details: {
        worldId: host.worldId,
        sessionId: target.sessionId,
        participantKey: target.participantKey,
        ...(reason !== undefined ? { reason } : {}),
      },
    });
    sendJson(res, 200, {
      ok: true,
      worldId: host.worldId,
      sessionId: target.sessionId,
      participantKey: target.participantKey,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  private requireAccounts(
    res: ServerResponse,
    auditAction?: string,
  ): AccountService | undefined {
    if (this.accounts === undefined) {
      if (auditAction !== undefined) {
        this.recordAudit({
          actor: "admin",
          action: auditAction,
          outcome: "failure",
          details: { error: "accounts_disabled" },
        });
      }
      sendJson(res, 503, { error: "accounts_disabled" });
      return undefined;
    }
    return this.accounts;
  }

  private sendAccountPersistenceError(
    res: ServerResponse,
    action: string,
    accountName: string | undefined,
    err: unknown,
  ): void {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error("account operation failed", {
      action,
      ...(accountName !== undefined ? { account: accountName } : {}),
      error: describeError(err),
    });
    this.recordAudit({
      actor: "admin",
      action: `admin.account.${action}`,
      outcome: "error",
      ...(accountName !== undefined ? { target: accountName } : {}),
      details: {
        error: "persistence_failed",
        ...(accountName !== undefined ? { account: accountName } : {}),
      },
    });
    sendJson(res, 500, { error: "persistence_failed", message });
  }

  private handleAccountsList(res: ServerResponse): void {
    const accounts = this.requireAccounts(res);
    if (accounts === undefined) return;
    sendJson(res, 200, { accounts: accounts.listAccounts() });
  }

  private async handleAccountCreate(res: ServerResponse, rawBody: Buffer): Promise<void> {
    const action = "admin.account.create";
    const accounts = this.requireAccounts(res, action);
    if (accounts === undefined) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString(UTF8));
    } catch {
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "failure",
        details: { error: "invalid_json" },
      });
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "failure",
        details: { error: "invalid_request" },
      });
      sendJson(res, 400, { error: "invalid_request", message: "body must be a JSON object" });
      return;
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.name !== "string") {
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "failure",
        details: { error: "invalid_request" },
      });
      sendJson(res, 400, { error: "invalid_request", message: "name must be a string" });
      return;
    }
    let roles: string[] | undefined;
    if (body.roles !== undefined) {
      if (!Array.isArray(body.roles) || !body.roles.every((role) => typeof role === "string")) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: body.name,
          details: { error: "invalid_request", account: body.name },
        });
        sendJson(res, 400, {
          error: "invalid_request",
          message: "roles must be an array of strings",
        });
        return;
      }
      roles = body.roles as string[];
    }

    try {
      const created = await accounts.createAccount(body.name, roles);
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "success",
        target: created.account.name,
        details: {
          account: created.account.name,
          roles: created.account.roles,
          disabled: created.account.disabled,
        },
      });
      sendJson(res, 201, { account: created.account, token: created.token });
    } catch (err) {
      if (err instanceof AccountExistsError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: body.name,
          details: { error: "account_exists", account: body.name },
        });
        sendJson(res, 409, { error: "account_exists" });
        return;
      }
      if (err instanceof AccountValidationError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: body.name,
          details: { error: "invalid_request", account: body.name },
        });
        sendJson(res, 400, { error: "invalid_request", message: err.message });
        return;
      }
      this.sendAccountPersistenceError(res, "create", body.name, err);
    }
  }

  private async handleAccountRotate(res: ServerResponse, accountName: string): Promise<void> {
    const action = "admin.account.rotate";
    const accounts = this.requireAccounts(res, action);
    if (accounts === undefined) return;
    try {
      const rotated = await accounts.rotateToken(accountName);
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "success",
        target: rotated.account.name,
        details: { account: rotated.account.name, roles: rotated.account.roles },
      });
      sendJson(res, 200, { account: rotated.account, token: rotated.token });
    } catch (err) {
      if (err instanceof AccountNotFoundError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "account_not_found", account: accountName },
        });
        sendJson(res, 404, { error: "account_not_found" });
        return;
      }
      if (err instanceof AccountValidationError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "invalid_request", account: accountName },
        });
        sendJson(res, 400, { error: "invalid_request", message: err.message });
        return;
      }
      this.sendAccountPersistenceError(res, "rotate", accountName, err);
    }
  }

  private async handleAccountSetDisabled(
    res: ServerResponse,
    accountName: string,
    disabled: boolean,
  ): Promise<void> {
    const action = disabled ? "admin.account.disable" : "admin.account.enable";
    const accounts = this.requireAccounts(res, action);
    if (accounts === undefined) return;
    try {
      const account = await accounts.setDisabled(accountName, disabled);
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "success",
        target: account.name,
        details: { account: account.name, disabled: account.disabled, roles: account.roles },
      });
      sendJson(res, 200, { account });
    } catch (err) {
      if (err instanceof AccountNotFoundError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "account_not_found", account: accountName },
        });
        sendJson(res, 404, { error: "account_not_found" });
        return;
      }
      if (err instanceof AccountValidationError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "invalid_request", account: accountName },
        });
        sendJson(res, 400, { error: "invalid_request", message: err.message });
        return;
      }
      this.sendAccountPersistenceError(
        res,
        disabled ? "disable" : "enable",
        accountName,
        err,
      );
    }
  }

  private async handleAccountDelete(res: ServerResponse, accountName: string): Promise<void> {
    const action = "admin.account.delete";
    const accounts = this.requireAccounts(res, action);
    if (accounts === undefined) return;
    try {
      const deleted = await accounts.deleteAccount(accountName);
      if (!deleted) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "account_not_found", account: accountName },
        });
        sendJson(res, 404, { error: "account_not_found" });
        return;
      }
      this.recordAudit({
        actor: "admin",
        action,
        outcome: "success",
        target: accountName,
        details: { account: accountName, deleted: true },
      });
      sendJson(res, 200, { ok: true, deleted: true });
    } catch (err) {
      if (err instanceof AccountValidationError) {
        this.recordAudit({
          actor: "admin",
          action,
          outcome: "failure",
          target: accountName,
          details: { error: "invalid_request", account: accountName },
        });
        sendJson(res, 400, { error: "invalid_request", message: err.message });
        return;
      }
      this.sendAccountPersistenceError(res, "delete", accountName, err);
    }
  }

  private renderMetrics(): string {
    const startedAt = this.startedAtMs ?? Date.now();
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    return this.manager !== undefined
      ? this.renderMultiWorldMetrics(uptimeSeconds)
      : this.renderSingleWorldMetrics(uptimeSeconds);
  }

  private renderSingleWorldMetrics(uptimeSeconds: number): string {
    const host = this.host!;
    const timing = host.getMetrics();
    const tickTiming = timing.tickTiming;
    const saveStatus = host.getSaveStatus();
    const metrics: Array<readonly [name: string, type: string, help: string, value: number]> = [
      ["pws_tick", "gauge", "Current world tick.", host.tick],
      ["pws_tick_rate", "gauge", "Configured simulation tick rate in Hz.", host.server.tickRate],
      ["pws_entities", "gauge", "Number of entities in the world.", host.server.world.entityCount()],
      ["pws_sessions", "gauge", "Number of active sessions.", host.server.listSessions().length],
      ["pws_connections", "gauge", "Number of attached client connections.", host.server.connectionCount],
      ["pws_saves_total", "counter", "Successful snapshot saves initiated by the host.", host.saves],
      ["pws_saves_failed_total", "counter", "Failed snapshot save attempts.", saveStatus.failedSaves],
      ["pws_save_in_flight", "gauge", "Whether a snapshot save is currently in flight (1 or 0).", saveStatus.inFlight ? 1 : 0],
      ["pws_save_pending", "gauge", "Whether a coalesced follow-up save is pending (1 or 0).", saveStatus.pending ? 1 : 0],
      ["pws_last_save_tick", "gauge", "Tick of the most recent successful snapshot (0 before first save).", saveStatus.lastSaveTick ?? 0],
      ["pws_last_save_duration_ms", "gauge", "Duration of the most recent save attempt in milliseconds.", saveStatus.lastSaveDurationMs ?? 0],
      ["pws_running", "gauge", "Whether the world host ticker is running (1 or 0).", host.running ? 1 : 0],
      ["pws_uptime_seconds", "gauge", "Ops server uptime in seconds.", uptimeSeconds],
      ["pws_ticks_total", "counter", "Number of measured simulation ticks.", tickTiming.ticks],
      ["pws_tick_ms", "gauge", "Duration of the last simulation tick in milliseconds.", tickTiming.lastMs],
      ["pws_tick_ema_ms", "gauge", "Exponentially weighted moving average tick duration in milliseconds.", tickTiming.emaMs],
      ["pws_tick_max_ms", "gauge", "Maximum observed simulation tick duration in milliseconds.", tickTiming.maxMs],
      ["pws_slow_ticks_total", "counter", "Number of ticks exceeding the slow tick threshold.", tickTiming.slowTicks],
      ["pws_slow_ticks_suppressed_total", "counter", "Number of slow ticks whose warning was throttled by the cooldown.", tickTiming.suppressedSlowTicks],
      ["pws_slow_tick_threshold_ms", "gauge", "Configured slow tick threshold in milliseconds.", tickTiming.slowTickMs],
      ["pws_traffic_bytes_sent_total", "counter", "Encoded outbound protocol payload bytes sent to clients.", timing.bandwidth.bytesSent],
      ["pws_traffic_frames_total", "counter", "Outbound protocol frames sent to clients.", timing.bandwidth.frames],
      ["pws_traffic_state_frames_total", "counter", "Outbound state frames sent to clients.", timing.bandwidth.stateFrames],
    ];

    const lines: string[] = [];
    for (const [name, type, help, value] of metrics) {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      lines.push(`${name} ${formatMetricValue(value)}`);
    }
    const systemMetrics: Array<{
      name: string;
      type: string;
      help: string;
      value: (system: SystemTimingSnapshot) => number;
    }> = [
      {
        name: "pws_system_last_ms",
        type: "gauge",
        help: "Duration of the last tick per system in milliseconds.",
        value: (system) => system.lastMs,
      },
      {
        name: "pws_system_ema_ms",
        type: "gauge",
        help: "Exponentially weighted moving average tick duration per system in milliseconds.",
        value: (system) => system.emaMs,
      },
      {
        name: "pws_system_max_ms",
        type: "gauge",
        help: "Maximum observed tick duration per system in milliseconds.",
        value: (system) => system.maxMs,
      },
      {
        name: "pws_system_total_ms",
        type: "counter",
        help: "Cumulative tick time per system in milliseconds.",
        value: (system) => system.totalMs,
      },
    ];
    for (const metric of systemMetrics) {
      lines.push(`# HELP ${metric.name} ${metric.help}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      for (const system of timing.systemTimings) {
        lines.push(
          `${metric.name}{${formatMetricLabels([["system", system.name]])}} ${formatMetricValue(metric.value(system))}`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  private renderMultiWorldMetrics(uptimeSeconds: number): string {
    const statuses = this.manager!.status();
    const lines: string[] = [];
    const timingsByWorld = new Map<string, HostTimingSnapshot | undefined>();
    const saveStatusByWorld = new Map<string, ReturnType<WorldHost["getSaveStatus"]> | undefined>();
    const hostMetricsByWorld = new Map<string, ReturnType<WorldHost["getMetrics"]> | undefined>();
    for (const status of statuses) {
      const host = this.manager!.get(status.worldId);
      const metrics = host?.getMetrics();
      hostMetricsByWorld.set(status.worldId, metrics);
      timingsByWorld.set(
        status.worldId,
        metrics === undefined
          ? undefined
          : { systemTimings: metrics.systemTimings, tickTiming: metrics.tickTiming },
      );
      saveStatusByWorld.set(status.worldId, host?.getSaveStatus());
    }
    const perWorldMetric = (
      name: string,
      type: string,
      help: string,
      value: (status: ManagedWorldStatus) => number,
      includeGameId: boolean,
    ) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      for (const status of statuses) {
        const labels: Array<readonly [string, string]> = [["world_id", status.worldId]];
        if (includeGameId) labels.push(["game_id", status.gameId]);
        lines.push(
          `${name}{${formatMetricLabels(labels)}} ${formatMetricValue(value(status))}`,
        );
      }
    };

    perWorldMetric(
      "pws_world_info",
      "gauge",
      "World identity and game id information.",
      () => 1,
      true,
    );
    perWorldMetric("pws_tick", "gauge", "Current world tick.", (status) => status.tick, false);
    perWorldMetric(
      "pws_tick_rate",
      "gauge",
      "Configured simulation tick rate in Hz.",
      (status) => status.tickRate,
      false,
    );
    perWorldMetric(
      "pws_entities",
      "gauge",
      "Number of entities in the world.",
      (status) => status.entities,
      false,
    );
    perWorldMetric(
      "pws_sessions",
      "gauge",
      "Number of active sessions.",
      (status) => status.sessions,
      false,
    );
    perWorldMetric(
      "pws_connections",
      "gauge",
      "Number of attached client connections.",
      (status) => status.connections,
      false,
    );
    perWorldMetric(
      "pws_saves_total",
      "counter",
      "Successful snapshot saves initiated by the host.",
      (status) => status.saves,
      false,
    );
    perWorldMetric(
      "pws_saves_failed_total",
      "counter",
      "Failed snapshot save attempts.",
      (status) => saveStatusByWorld.get(status.worldId)?.failedSaves ?? 0,
      false,
    );
    perWorldMetric(
      "pws_save_in_flight",
      "gauge",
      "Whether a snapshot save is currently in flight (1 or 0).",
      (status) => (saveStatusByWorld.get(status.worldId)?.inFlight ? 1 : 0),
      false,
    );
    perWorldMetric(
      "pws_save_pending",
      "gauge",
      "Whether a coalesced follow-up save is pending (1 or 0).",
      (status) => (saveStatusByWorld.get(status.worldId)?.pending ? 1 : 0),
      false,
    );
    perWorldMetric(
      "pws_last_save_tick",
      "gauge",
      "Tick of the most recent successful snapshot (0 before first save).",
      (status) => saveStatusByWorld.get(status.worldId)?.lastSaveTick ?? 0,
      false,
    );
    perWorldMetric(
      "pws_last_save_duration_ms",
      "gauge",
      "Duration of the most recent save attempt in milliseconds.",
      (status) => saveStatusByWorld.get(status.worldId)?.lastSaveDurationMs ?? 0,
      false,
    );
    perWorldMetric(
      "pws_running",
      "gauge",
      "Whether the world host ticker is running (1 or 0).",
      (status) => (status.running ? 1 : 0),
      false,
    );
    perWorldMetric(
      "pws_ticks_total",
      "counter",
      "Number of measured simulation ticks.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.ticks ?? 0,
      false,
    );
    perWorldMetric(
      "pws_tick_ms",
      "gauge",
      "Duration of the last simulation tick in milliseconds.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.lastMs ?? 0,
      false,
    );
    perWorldMetric(
      "pws_tick_ema_ms",
      "gauge",
      "Exponentially weighted moving average tick duration in milliseconds.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.emaMs ?? 0,
      false,
    );
    perWorldMetric(
      "pws_tick_max_ms",
      "gauge",
      "Maximum observed simulation tick duration in milliseconds.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.maxMs ?? 0,
      false,
    );
    perWorldMetric(
      "pws_slow_ticks_total",
      "counter",
      "Number of ticks exceeding the slow tick threshold.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.slowTicks ?? 0,
      false,
    );
    perWorldMetric(
      "pws_slow_ticks_suppressed_total",
      "counter",
      "Number of slow ticks whose warning was throttled by the cooldown.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.suppressedSlowTicks ?? 0,
      false,
    );
    perWorldMetric(
      "pws_slow_tick_threshold_ms",
      "gauge",
      "Configured slow tick threshold in milliseconds.",
      (status) => timingsByWorld.get(status.worldId)?.tickTiming.slowTickMs ?? 0,
      false,
    );
    perWorldMetric(
      "pws_traffic_bytes_sent_total",
      "counter",
      "Encoded outbound protocol payload bytes sent to clients.",
      (status) => hostMetricsByWorld.get(status.worldId)?.bandwidth.bytesSent ?? 0,
      false,
    );
    perWorldMetric(
      "pws_traffic_frames_total",
      "counter",
      "Outbound protocol frames sent to clients.",
      (status) => hostMetricsByWorld.get(status.worldId)?.bandwidth.frames ?? 0,
      false,
    );
    perWorldMetric(
      "pws_traffic_state_frames_total",
      "counter",
      "Outbound state frames sent to clients.",
      (status) => hostMetricsByWorld.get(status.worldId)?.bandwidth.stateFrames ?? 0,
      false,
    );

    const systemMetrics: Array<{
      name: string;
      type: string;
      help: string;
      value: (system: SystemTimingSnapshot) => number;
    }> = [
      {
        name: "pws_system_last_ms",
        type: "gauge",
        help: "Duration of the last tick per system in milliseconds.",
        value: (system) => system.lastMs,
      },
      {
        name: "pws_system_ema_ms",
        type: "gauge",
        help: "Exponentially weighted moving average tick duration per system in milliseconds.",
        value: (system) => system.emaMs,
      },
      {
        name: "pws_system_max_ms",
        type: "gauge",
        help: "Maximum observed tick duration per system in milliseconds.",
        value: (system) => system.maxMs,
      },
      {
        name: "pws_system_total_ms",
        type: "counter",
        help: "Cumulative tick time per system in milliseconds.",
        value: (system) => system.totalMs,
      },
    ];
    for (const metric of systemMetrics) {
      lines.push(`# HELP ${metric.name} ${metric.help}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      for (const status of statuses) {
        const timing = timingsByWorld.get(status.worldId);
        if (timing === undefined) continue;
        for (const system of timing.systemTimings) {
          lines.push(
            `${metric.name}{${formatMetricLabels([
              ["world_id", status.worldId],
              ["system", system.name],
            ])}} ${formatMetricValue(metric.value(system))}`,
          );
        }
      }
    }

    lines.push("# HELP pws_uptime_seconds Ops server uptime in seconds.");
    lines.push("# TYPE pws_uptime_seconds gauge");
    lines.push(`pws_uptime_seconds ${formatMetricValue(uptimeSeconds)}`);
    lines.push("# HELP pws_worlds_total Number of configured worlds.");
    lines.push("# TYPE pws_worlds_total gauge");
    lines.push(`pws_worlds_total ${formatMetricValue(statuses.length)}`);
    return `${lines.join("\n")}\n`;
  }
}
