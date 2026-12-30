/**
 * Single-port multi-world WebSocket gateway.
 *
 * Routes an upgrade to a managed WorldHost by URL path:
 * - `${pathPrefix}/<worldId>` (single path segment, URL-decoded)
 * - "/" or exactly `${pathPrefix}` when a default world is configured
 *
 * Normal HTTP requests get a JSON 404. Each socket is wrapped in a
 * ClientConnection and attached to the routed world's WorldServer; the
 * gateway only adapts transport concerns (routing, caps, heartbeat, framing).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { createLogger, type Logger } from "../core/logger.js";
import { DEFAULT_MAX_MESSAGE_BYTES } from "../protocol/messages.js";
import {
  DEFAULT_MAX_BUFFERED_BYTES,
  sendWithBackpressure,
} from "./backpressure.js";
import { rawDataToBytes } from "./ws-gateway.js";
import type { ClientConnection } from "./connection.js";
import type { WorldHost } from "./host.js";
import type { WorldManager } from "./world-manager.js";

export interface WorldGatewayOptions {
  worlds: WorldManager;
  /** TCP port; 0 asks the OS for an ephemeral port. Must be an integer in [0, 65535]. */
  port: number;
  /** Bind address (default "0.0.0.0"). */
  host?: string;
  /** Path prefix for world routes; default "/worlds". Routes are `${prefix}/<worldId>`. Must start with "/" and not end with "/". */
  pathPrefix?: string;
  /** Optional default world routed from "/" and exactly the prefix path. */
  defaultWorldId?: string;
  /** Maximum concurrent sockets per world; 0 means unlimited (default 0). */
  maxConnectionsPerWorld?: number;
  /** Maximum concurrent sockets across all worlds; 0 means unlimited (default 0). */
  maxConnections?: number;
  /** Protocol-level heartbeat interval in ms; 0 disables (default 30000). */
  heartbeatIntervalMs?: number;
  /** Maximum inbound frame size enforced by ws (default 65536). */
  maxPayloadBytes?: number;
  /** Outbound buffered bytes per socket before termination; integer >= 0, 0 disables (default 2097152). */
  maxBufferedBytes?: number;
  logger?: Logger;
}

export interface WorldGatewayAddress {
  host: string;
  port: number;
}

interface TrackedSocket {
  ws: WebSocket;
  connection: ClientConnection;
  host: WorldHost;
  worldId: string;
  alive: boolean;
  detached: boolean;
}

type RouteResult =
  | { host: WorldHost; worldId: string }
  | { error: "unknown_world" | "not_found" };

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000;
const DEFAULT_PATH_PREFIX = "/worlds";

export class WorldGateway {
  private readonly worlds: WorldManager;
  private readonly host: string;
  private readonly port: number;
  private readonly pathPrefix: string;
  private readonly defaultWorldId: string | undefined;
  private readonly maxConnectionsPerWorld: number;
  private readonly maxConnections: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxPayloadBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly logger: Logger;

  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private starting = false;
  private closing: Promise<void> | null = null;
  private nextConnId = 1;
  private readonly sockets = new Map<WebSocket, TrackedSocket>();
  private readonly worldCounts = new Map<string, number>();

  constructor(options: WorldGatewayOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("WorldGateway: options must be an object");
    }
    const worlds = options.worlds;
    if (
      worlds === null ||
      typeof worlds !== "object" ||
      typeof worlds.get !== "function" ||
      typeof worlds.require !== "function"
    ) {
      throw new Error("WorldGateway: options.worlds must be a WorldManager");
    }
    if (
      typeof options.port !== "number" ||
      !Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535
    ) {
      throw new Error(
        `WorldGateway: port must be an integer in [0, 65535], got ${String(options.port)}`,
      );
    }
    const host = options.host ?? "0.0.0.0";
    if (typeof host !== "string" || host.length === 0) {
      throw new Error("WorldGateway: host must be a non-empty string");
    }
    const pathPrefix = options.pathPrefix ?? DEFAULT_PATH_PREFIX;
    if (
      typeof pathPrefix !== "string" ||
      !pathPrefix.startsWith("/") ||
      pathPrefix.endsWith("/")
    ) {
      throw new Error(
        `WorldGateway: pathPrefix must start with "/" and not end with "/", got ${JSON.stringify(pathPrefix)}`,
      );
    }
    const maxConnectionsPerWorld = options.maxConnectionsPerWorld ?? 0;
    if (!Number.isInteger(maxConnectionsPerWorld) || maxConnectionsPerWorld < 0) {
      throw new Error(
        `WorldGateway: maxConnectionsPerWorld must be an integer >= 0, got ${String(maxConnectionsPerWorld)}`,
      );
    }
    const maxConnections = options.maxConnections ?? 0;
    if (!Number.isInteger(maxConnections) || maxConnections < 0) {
      throw new Error(
        `WorldGateway: maxConnections must be an integer >= 0, got ${String(maxConnections)}`,
      );
    }
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 0) {
      throw new Error(
        `WorldGateway: heartbeatIntervalMs must be an integer >= 0 (0 disables), got ${String(heartbeatIntervalMs)}`,
      );
    }
    const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    if (!Number.isInteger(maxPayloadBytes) || maxPayloadBytes <= 0) {
      throw new Error(
        `WorldGateway: maxPayloadBytes must be a positive integer, got ${String(maxPayloadBytes)}`,
      );
    }
    const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    if (!Number.isInteger(maxBufferedBytes) || maxBufferedBytes < 0) {
      throw new Error(
        `WorldGateway: maxBufferedBytes must be an integer >= 0 (0 disables), got ${String(maxBufferedBytes)}`,
      );
    }
    let defaultWorldId: string | undefined;
    if (options.defaultWorldId !== undefined) {
      if (typeof options.defaultWorldId !== "string" || options.defaultWorldId.length === 0) {
        throw new Error("WorldGateway: defaultWorldId must be a non-empty string when provided");
      }
      if (worlds.get(options.defaultWorldId) === undefined) {
        throw new Error(
          `WorldGateway: defaultWorldId "${options.defaultWorldId}" is not a managed world`,
        );
      }
      defaultWorldId = options.defaultWorldId;
    }

    this.worlds = worlds;
    this.host = host;
    this.port = options.port;
    this.pathPrefix = pathPrefix;
    this.defaultWorldId = defaultWorldId;
    this.maxConnectionsPerWorld = maxConnectionsPerWorld;
    this.maxConnections = maxConnections;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxBufferedBytes = maxBufferedBytes;
    this.logger = options.logger ?? createLogger("world-gateway");
  }

  /** Number of currently tracked, attached client sockets (all worlds). */
  get clientCount(): number {
    return this.sockets.size;
  }

  /** Begin listening. Resolves with the bound address (port 0 -> actual port). */
  async start(): Promise<WorldGatewayAddress> {
    if (this.httpServer !== null || this.starting) {
      throw new Error("WorldGateway: already started");
    }
    this.starting = true;

    const httpServer = createServer((req, res) => this.handleHttpRequest(req, res));
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
      clientTracking: false,
      perMessageDeflate: { threshold: 1024 },
    });
    this.httpServer = httpServer;
    this.wss = wss;

    httpServer.on("clientError", (_err, socket) => {
      try {
        if (socket.writable) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } else {
          socket.destroy();
        }
      } catch {
        try {
          socket.destroy();
        } catch {
          // best effort
        }
      }
    });
    httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          httpServer.off("listening", onListening);
          httpServer.off("error", onError);
        };
        const onListening = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        httpServer.once("listening", onListening);
        httpServer.once("error", onError);
        httpServer.listen({ port: this.port, host: this.host });
      });
    } catch (err) {
      this.starting = false;
      this.httpServer = null;
      this.wss = null;
      try {
        await new Promise<void>((resolve) => {
          try {
            wss.close(() => resolve());
          } catch {
            resolve();
          }
        });
      } catch {
        // best effort
      }
      try {
        httpServer.close();
      } catch {
        // best effort
      }
      throw err;
    }

    this.starting = false;
    httpServer.on("error", (err: Error) => {
      this.logger.error("world gateway http server error", { error: err.message });
    });

    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      this.httpServer = null;
      this.wss = null;
      this.stopHeartbeat();
      await new Promise<void>((resolve) => {
        try {
          httpServer.close(() => resolve());
        } catch {
          resolve();
        }
      });
      try {
        await new Promise<void>((resolve) => {
          try {
            wss.close(() => resolve());
          } catch {
            resolve();
          }
        });
      } catch {
        // best effort
      }
      throw new Error("WorldGateway: server did not report a TCP address");
    }

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => this.heartbeatTick(), this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }
    return { host: addr.address, port: addr.port };
  }

  /** Stop accepting clients, terminate all sockets and close the HTTP server. Idempotent. */
  async close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    const httpServer = this.httpServer;
    const wss = this.wss;
    if (httpServer === null && wss === null) return;
    this.httpServer = null;
    this.wss = null;
    this.stopHeartbeat();

    const closing = (async () => {
      for (const tracked of [...this.sockets.values()]) {
        if (!tracked.detached) {
          tracked.detached = true;
          try {
            tracked.host.server.detachConnection(tracked.connection);
          } catch (err) {
            this.logger.error("error during detach", {
              connectionId: tracked.connection.id,
              worldId: tracked.worldId,
              error: err instanceof Error ? err.stack : String(err),
            });
          }
        }
        try {
          tracked.ws.terminate();
        } catch {
          // best effort
        }
      }
      this.sockets.clear();
      this.worldCounts.clear();

      const tasks: Promise<void>[] = [];
      if (wss !== null) {
        tasks.push(
          new Promise<void>((resolve) => {
            try {
              wss.close(() => resolve());
            } catch {
              resolve();
            }
          }),
        );
      }
      if (httpServer !== null) {
        tasks.push(
          new Promise<void>((resolve) => {
            try {
              httpServer.close(() => resolve());
            } catch {
              resolve();
            }
            try {
              httpServer.closeAllConnections();
            } catch {
              // best effort
            }
          }),
        );
      }
      await Promise.all(tasks);
    })();

    this.closing = closing;
    try {
      await closing;
    } finally {
      if (this.closing === closing) this.closing = null;
    }
  }

  /** Bound address, or null when not listening. */
  address(): WorldGatewayAddress | null {
    const server = this.httpServer;
    if (server === null) return null;
    const addr = server.address();
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

  // ---------------------------------------------------------------------------
  // HTTP + upgrade routing
  // ---------------------------------------------------------------------------

  private handleHttpRequest(_req: IncomingMessage, res: ServerResponse): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = Buffer.from(JSON.stringify({ error: "not_found" }), "utf8");
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", payload.length);
    res.end(payload);
  }

  private resolveRoute(pathname: string): RouteResult {
    const worldPrefix = `${this.pathPrefix}/`;
    if (pathname.startsWith(worldPrefix)) {
      const rawId = pathname.slice(worldPrefix.length);
      if (rawId.length > 0 && !rawId.includes("/")) {
        let worldId: string;
        try {
          worldId = decodeURIComponent(rawId);
        } catch {
          return { error: "unknown_world" };
        }
        const host = this.worlds.get(worldId);
        if (host !== undefined) {
          return { host, worldId };
        }
      }
      return { error: "unknown_world" };
    }
    if (
      this.defaultWorldId !== undefined &&
      (pathname === "/" || pathname === this.pathPrefix)
    ) {
      const host = this.worlds.get(this.defaultWorldId);
      if (host !== undefined) {
        return { host, worldId: this.defaultWorldId };
      }
    }
    return { error: "not_found" };
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {
      // Individual connection errors are handled by ws or the rejection path.
    });
    const wss = this.wss;
    if (wss === null) {
      this.rejectUpgrade(socket, 503, "not_ready", "Service Unavailable");
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      this.rejectUpgrade(socket, 400, "bad_request", "Bad Request");
      return;
    }
    const route = this.resolveRoute(pathname);
    if ("error" in route) {
      this.rejectUpgrade(socket, 404, route.error, "Not Found");
      return;
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnection(ws, req, route.host, route.worldId);
      });
    } catch (err) {
      this.logger.warn("websocket upgrade failed", {
        worldId: route.worldId,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        socket.destroy();
      } catch {
        // best effort
      }
    }
  }

  private rejectUpgrade(
    socket: Duplex,
    status: number,
    error: string,
    statusText: string,
  ): void {
    const body = Buffer.from(JSON.stringify({ error }), "utf8");
    const response = Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${status} ${statusText}\r\n` +
          "Content-Type: application/json; charset=utf-8\r\n" +
          "Cache-Control: no-store\r\n" +
          "Connection: close\r\n" +
          `Content-Length: ${body.length}\r\n\r\n`,
        "utf8",
      ),
      body,
    ]);
    try {
      if (socket.writable) {
        socket.end(response, () => {
          try {
            socket.destroy();
          } catch {
            // best effort
          }
        });
      } else {
        socket.destroy();
      }
    } catch {
      try {
        socket.destroy();
      } catch {
        // best effort
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Socket lifecycle
  // ---------------------------------------------------------------------------

  private onConnection(
    ws: WebSocket,
    _req: IncomingMessage,
    host: WorldHost,
    worldId: string,
  ): void {
    if (this.maxConnections > 0 && this.sockets.size >= this.maxConnections) {
      this.logger.warn("rejecting websocket connection: maxConnections reached", {
        worldId,
        maxConnections: this.maxConnections,
      });
      this.rejectSocket(ws, { worldId });
      return;
    }
    const worldCount = this.worldCounts.get(worldId) ?? 0;
    if (this.maxConnectionsPerWorld > 0 && worldCount >= this.maxConnectionsPerWorld) {
      this.logger.warn("rejecting websocket connection: maxConnectionsPerWorld reached", {
        worldId,
        maxConnectionsPerWorld: this.maxConnectionsPerWorld,
      });
      this.rejectSocket(ws, { worldId });
      return;
    }

    const id = `c${this.nextConnId++}`;
    const connection: ClientConnection = {
      id,
      send: (raw: string | Uint8Array) => {
        sendWithBackpressure(ws, raw, {
          maxBufferedBytes: this.maxBufferedBytes,
          logger: this.logger,
          connectionId: id,
        });
      },
      close: (code?: number, reason?: string) => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          try {
            ws.close(code, reason);
          } catch {
            ws.terminate();
          }
        }
      },
    };
    const tracked: TrackedSocket = {
      ws,
      connection,
      host,
      worldId,
      alive: true,
      detached: false,
    };
    this.sockets.set(ws, tracked);
    this.worldCounts.set(worldId, worldCount + 1);

    try {
      host.server.attachConnection(connection);
    } catch (err) {
      this.logger.error("failed to attach websocket connection", {
        connectionId: id,
        worldId,
        error: err instanceof Error ? err.stack : String(err),
      });
      tracked.detached = true;
      this.untrackSocket(ws);
      try {
        ws.close(1011, "internal error");
      } catch {
        ws.terminate();
      }
      return;
    }

    ws.on("pong", () => {
      tracked.alive = true;
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      const frame = isBinary
        ? rawDataToBytes(data)
        : typeof data === "string"
          ? data
          : Buffer.from(rawDataToBytes(data)).toString("utf8");
      try {
        host.server.handleRawMessage(connection, frame);
      } catch (err) {
        this.logger.error("unhandled error while processing client message", {
          connectionId: id,
          worldId,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });

    ws.on("close", () => {
      this.untrackSocket(ws);
      if (tracked.detached) return;
      tracked.detached = true;
      try {
        host.server.detachConnection(connection);
      } catch (err) {
        this.logger.error("error during detach", {
          connectionId: id,
          worldId,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });

    ws.on("error", (err) => {
      this.logger.warn("websocket client error", {
        connectionId: id,
        worldId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private rejectSocket(ws: WebSocket, fields: Record<string, unknown>): void {
    ws.on("error", (err) => {
      this.logger.warn("websocket rejected client error", {
        ...fields,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    try {
      ws.close(1013, "try again later");
    } catch {
      ws.terminate();
    }
  }

  private untrackSocket(ws: WebSocket): void {
    const tracked = this.sockets.get(ws);
    if (tracked === undefined) return;
    this.sockets.delete(ws);
    const nextCount = (this.worldCounts.get(tracked.worldId) ?? 1) - 1;
    if (nextCount <= 0) {
      this.worldCounts.delete(tracked.worldId);
    } else {
      this.worldCounts.set(tracked.worldId, nextCount);
    }
  }

  // ---------------------------------------------------------------------------
  // Heartbeat
  // ---------------------------------------------------------------------------

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private heartbeatTick(): void {
    for (const [ws, tracked] of this.sockets) {
      if (!tracked.alive) {
        this.logger.warn("terminating unresponsive websocket client", {
          connectionId: tracked.connection.id,
          worldId: tracked.worldId,
        });
        try {
          ws.terminate();
        } catch {
          // best effort
        }
        continue;
      }
      tracked.alive = false;
      try {
        ws.ping();
      } catch (err) {
        this.logger.warn("failed to ping websocket client; terminating", {
          connectionId: tracked.connection.id,
          worldId: tracked.worldId,
          error: err instanceof Error ? err.message : String(err),
        });
        try {
          ws.terminate();
        } catch {
          // best effort
        }
      }
    }
  }
}
