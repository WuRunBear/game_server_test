/**
 * Generic HTTP operations server for a WorldHost.
 *
 * Public endpoints:
 * - GET /health   JSON liveness/identity summary
 * - GET /metrics  Prometheus text exposition format
 *
 * Admin endpoints (disabled unless an adminToken is configured):
 * - GET  /status       JSON detailed status + sessions (Bearer auth)
 * - POST /admin/save   Trigger host.saveNow() (Bearer auth)
 *
 * Uses only node:http. Request bodies are drained with a small cap and never
 * interpreted; admin credentials are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createLogger, type Logger } from "../core/logger.js";
import type { WorldHost } from "./host.js";

export interface OpsServerOptions {
  host: WorldHost;
  /** TCP port; 0 asks the OS for an ephemeral port. Must be an integer in [0, 65535]. */
  port: number;
  /** Bind address (default "127.0.0.1"). */
  bindHost?: string;
  /** Bearer token enabling admin endpoints; absent or empty disables them. */
  adminToken?: string;
  logger?: Logger;
}

export interface OpsServerAddress {
  host: string;
  port: number;
}

const DEFAULT_BIND_HOST = "127.0.0.1";
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const UTF8 = "utf8";

type DrainResult = "ok" | "too_large" | "aborted";

function drainRequestBody(req: IncomingMessage, maxBytes: number): Promise<DrainResult> {
  return new Promise((resolve) => {
    if (req.readableEnded) {
      resolve("ok");
      return;
    }

    let bytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAborted);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const finish = (result: DrainResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer | string) => {
      bytes += typeof chunk === "string" ? Buffer.byteLength(chunk, UTF8) : chunk.length;
      if (bytes > maxBytes) {
        finish("too_large");
        // Keep consuming (and discarding) the rest of the body so the socket
        // does not stall; nothing is buffered.
        req.resume();
      }
    };
    const onEnd = () => finish("ok");
    const onAborted = () => finish("aborted");
    const onClose = () => {
      if (!req.complete) finish("aborted");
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

function describeError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}

export class OpsServer {
  private readonly host: WorldHost;
  private readonly port: number;
  private readonly bindHost: string;
  private readonly adminToken: string | undefined;
  private readonly logger: Logger;

  private server: Server | null = null;
  private starting = false;
  private startedAtMs: number | null = null;
  private closing: Promise<void> | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(options: OpsServerOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("OpsServer: options must be an object");
    }
    if (options.host === null || typeof options.host !== "object") {
      throw new Error("OpsServer: options.host is required");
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

    this.host = options.host;
    this.port = options.port;
    this.bindHost = bindHost;
    this.adminToken =
      options.adminToken !== undefined && options.adminToken.length > 0
        ? options.adminToken
        : undefined;
    this.logger = options.logger ?? createLogger("ops-server");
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
    this.startedAtMs = Date.now();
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
    const drain = await drainRequestBody(req, MAX_REQUEST_BODY_BYTES);
    if (drain === "aborted") return;
    if (drain === "too_large") {
      sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });
      return;
    }

    let pathname: string;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      pathname = url.pathname;
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }

    const method = req.method ?? "";

    if (pathname === "/health") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      const host = this.host;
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
      return;
    }

    if (pathname === "/metrics") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      sendText(res, 200, "text/plain; version=0.0.4; charset=utf-8", this.renderMetrics());
      return;
    }

    if (pathname === "/status") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
        return;
      }
      if (!this.authorizeAdmin(req, res)) return;
      const host = this.host;
      const startedAt = this.startedAtMs ?? Date.now();
      const uptimeMs = Math.max(0, Date.now() - startedAt);
      sendJson(res, 200, {
        worldId: host.worldId,
        gameId: host.gameId,
        tick: host.tick,
        tickRate: host.server.tickRate,
        running: host.running,
        uptimeMs,
        startedAt,
        saves: host.saves,
        entities: host.server.world.entityCount(),
        connections: host.server.connectionCount,
        sessions: host.server.listSessions().map((session) => ({
          sessionId: session.sessionId,
          participantKey: session.participantKey,
          entityId: session.entityId,
          connectedAtTick: session.connectedAtTick,
        })),
      });
      return;
    }

    if (pathname === "/admin/save") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      if (!this.authorizeAdmin(req, res)) return;
      await this.handleManualSave(res);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  private authorizeAdmin(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.adminToken === undefined) {
      sendJson(res, 503, { error: "admin_disabled" });
      return false;
    }
    if (!this.isAuthorized(req.headers.authorization, this.adminToken)) {
      sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return false;
    }
    return true;
  }

  private isAuthorized(header: string | string[] | undefined, expectedToken: string): boolean {
    if (typeof header !== "string") return false;
    const space = header.indexOf(" ");
    if (space <= 0) return false;
    const scheme = header.slice(0, space);
    if (scheme.toLowerCase() !== "bearer") return false;
    const provided = header.slice(space + 1);
    if (provided.length === 0) return false;
    // Hash both sides so the comparison is constant-time regardless of length.
    const expectedDigest = createHash("sha256").update(expectedToken, UTF8).digest();
    const providedDigest = createHash("sha256").update(provided, UTF8).digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }

  private async handleManualSave(res: ServerResponse): Promise<void> {
    try {
      await this.host.saveNow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("manual save failed", {
        worldId: this.host.worldId,
        error: describeError(err),
      });
      sendJson(res, 500, { ok: false, error: "save_failed", message });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      persisted: this.host.store !== undefined,
      tick: this.host.tick,
      saves: this.host.saves,
    });
  }

  private renderMetrics(): string {
    const host = this.host;
    const startedAt = this.startedAtMs ?? Date.now();
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const metrics: Array<readonly [name: string, type: string, help: string, value: number]> = [
      ["pws_tick", "gauge", "Current world tick.", host.tick],
      ["pws_tick_rate", "gauge", "Configured simulation tick rate in Hz.", host.server.tickRate],
      ["pws_entities", "gauge", "Number of entities in the world.", host.server.world.entityCount()],
      ["pws_sessions", "gauge", "Number of active sessions.", host.server.listSessions().length],
      ["pws_connections", "gauge", "Number of attached client connections.", host.server.connectionCount],
      ["pws_saves_total", "counter", "Successful snapshot saves initiated by the host.", host.saves],
      ["pws_running", "gauge", "Whether the world host ticker is running (1 or 0).", host.running ? 1 : 0],
      ["pws_uptime_seconds", "gauge", "Ops server uptime in seconds.", uptimeSeconds],
    ];

    const lines: string[] = [];
    for (const [name, type, help, value] of metrics) {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      lines.push(`${name} ${formatMetricValue(value)}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
