/**
 * Public WebSocket shard router.
 *
 * Listens on the public WebSocket port and transparently proxies upgrades and
 * raw WebSocket frames (after the HTTP upgrade) to the upstream shard process
 * that hosts the requested world:
 * - `/worlds/<worldId>` -> the shard registered for `<worldId>`
 * - `/` or exactly `<pathPrefix>` -> the configured default world's shard
 *
 * Unknown worlds and malformed world paths are rejected with HTTP 404 JSON
 * before the upgrade, matching `WorldGateway`. Because frames are proxied at
 * the TCP level, WebSocket close codes, ping/pong, and upstream HTTP handshake
 * responses are preserved verbatim. Upstream connection failures return HTTP
 * 502 `{"error":"upstream_unavailable"}`.
 *
 * `GET /health` exposes router/registry/runtime introspection (plus optional
 * supervisor-provided worker status); other non-upgrade requests get JSON 404.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createLogger, type Logger } from "../core/logger.js";
import { DEFAULT_MAX_BUFFERED_BYTES } from "./backpressure.js";

export interface ShardRouterShard {
  /** Non-empty unique shard identifier. */
  shardId: string;
  /** Upstream shard host (default "127.0.0.1"). */
  host?: string;
  /** Upstream shard WebSocket port (1..65535). */
  port: number;
  /** World ids hosted by this shard; globally unique across shards. */
  worlds: readonly string[];
}

export interface ShardRouterOptions {
  shards: readonly ShardRouterShard[];
  /** Public listening port; 0 asks the OS for an ephemeral port. */
  port: number;
  /** Public bind host (default "0.0.0.0"). */
  host?: string;
  /** World route prefix (default "/worlds"); no trailing slash. */
  pathPrefix?: string;
  /** Optional default world routed from "/" and exactly the prefix path. */
  defaultWorldId?: string;
  /** Per-direction tunnel buffer cap before terminating a slow connection; 0 disables (default 2 MiB). */
  maxBufferedBytes?: number;
  /** Upstream TCP connect timeout in ms (default 5000). */
  connectTimeoutMs?: number;
  /** Optional extra health payload (for example supervisor worker status). */
  statusProvider?: () => Record<string, unknown>;
  logger?: Logger;
}

export interface ShardRouterAddress {
  host: string;
  port: number;
}

export interface ShardRouteInfo {
  worldId: string;
  shardId: string;
  host: string;
  port: number;
}

export interface ShardRuntimeStatus {
  running: boolean;
  address: ShardRouterAddress | null;
  pathPrefix: string;
  defaultWorldId: string | null;
  shards: Array<{
    shardId: string;
    host: string;
    port: number;
    worlds: string[];
    activeConnections: number;
    totalConnections: number;
    lastError: string | null;
    lastErrorAt: number | null;
  }>;
  worlds: ShardRouteInfo[];
  activeConnections: number;
  totalConnections: number;
}

interface ResolvedShard {
  readonly shardId: string;
  readonly host: string;
  readonly port: number;
  readonly worlds: readonly string[];
}

interface ShardStats {
  activeConnections: number;
  totalConnections: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

interface Tunnel {
  readonly id: number;
  readonly worldId: string;
  readonly shardId: string;
  readonly client: Duplex;
  readonly upstream: Socket;
  closed: boolean;
}

type RouteResult =
  | { worldId: string; shard: ResolvedShard }
  | { error: "unknown_world" | "not_found" };

const DEFAULT_PATH_PREFIX = "/worlds";

export class ShardRouter {
  private readonly shards: readonly ResolvedShard[];
  private readonly routes = new Map<string, { worldId: string; shard: ResolvedShard }>();
  private readonly stats = new Map<string, ShardStats>();
  private readonly host: string;
  private readonly port: number;
  private readonly pathPrefix: string;
  private readonly defaultWorldId: string | undefined;
  private readonly maxBufferedBytes: number;
  private readonly connectTimeoutMs: number;
  private readonly statusProvider: (() => Record<string, unknown>) | undefined;
  private readonly logger: Logger;

  private httpServer: Server | null = null;
  private starting = false;
  private closing: Promise<void> | null = null;
  private nextTunnelId = 1;
  private totalConnections = 0;
  private readonly tunnels = new Map<number, Tunnel>();

  constructor(options: ShardRouterOptions) {
    if (options === null || typeof options !== "object") {
      throw new Error("ShardRouter: options must be an object");
    }
    if (!Array.isArray(options.shards) || options.shards.length === 0) {
      throw new Error("ShardRouter: shards must be a non-empty array");
    }
    if (
      typeof options.port !== "number" ||
      !Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535
    ) {
      throw new Error(
        `ShardRouter: port must be an integer in [0, 65535], got ${String(options.port)}`,
      );
    }
    const host = options.host ?? "0.0.0.0";
    if (typeof host !== "string" || host.length === 0) {
      throw new Error("ShardRouter: host must be a non-empty string");
    }
    const pathPrefix = options.pathPrefix ?? DEFAULT_PATH_PREFIX;
    if (
      typeof pathPrefix !== "string" ||
      !pathPrefix.startsWith("/") ||
      pathPrefix.endsWith("/")
    ) {
      throw new Error(
        `ShardRouter: pathPrefix must start with "/" and not end with "/", got ${JSON.stringify(pathPrefix)}`,
      );
    }
    const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    if (!Number.isInteger(maxBufferedBytes) || maxBufferedBytes < 0) {
      throw new Error(
        `ShardRouter: maxBufferedBytes must be an integer >= 0, got ${String(maxBufferedBytes)}`,
      );
    }
    const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1) {
      throw new Error(
        `ShardRouter: connectTimeoutMs must be a positive integer, got ${String(connectTimeoutMs)}`,
      );
    }
    if (options.statusProvider !== undefined && typeof options.statusProvider !== "function") {
      throw new Error("ShardRouter: statusProvider must be a function when provided");
    }

    const seenShardIds = new Set<string>();
    const shards: ResolvedShard[] = [];
    for (const raw of options.shards) {
      if (raw === null || typeof raw !== "object") {
        throw new Error("ShardRouter: each shard must be an object");
      }
      if (typeof raw.shardId !== "string" || raw.shardId.length === 0) {
        throw new Error("ShardRouter: each shard must have a non-empty shardId");
      }
      if (seenShardIds.has(raw.shardId)) {
        throw new Error(`ShardRouter: duplicate shardId "${raw.shardId}"`);
      }
      seenShardIds.add(raw.shardId);
      if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
        throw new Error(
          `ShardRouter: shard "${raw.shardId}" port must be an integer in [1, 65535], got ${String(raw.port)}`,
        );
      }
      const shardHost = raw.host ?? "127.0.0.1";
      if (typeof shardHost !== "string" || shardHost.length === 0) {
        throw new Error(`ShardRouter: shard "${raw.shardId}" host must be a non-empty string`);
      }
      if (!Array.isArray(raw.worlds) || raw.worlds.length === 0) {
        throw new Error(
          `ShardRouter: shard "${raw.shardId}" worlds must be a non-empty array`,
        );
      }
      const worlds: string[] = [];
      for (const worldId of raw.worlds) {
        if (typeof worldId !== "string" || worldId.length === 0) {
          throw new Error(
            `ShardRouter: shard "${raw.shardId}" contains an invalid world id`,
          );
        }
        if (this.routes.has(worldId)) {
          throw new Error(`ShardRouter: duplicate world route "${worldId}"`);
        }
        worlds.push(worldId);
      }
      const shard: ResolvedShard = {
        shardId: raw.shardId,
        host: shardHost,
        port: raw.port,
        worlds,
      };
      shards.push(shard);
      for (const worldId of worlds) {
        this.routes.set(worldId, { worldId, shard });
      }
      this.stats.set(raw.shardId, {
        activeConnections: 0,
        totalConnections: 0,
        lastError: null,
        lastErrorAt: null,
      });
    }

    let defaultWorldId: string | undefined;
    if (options.defaultWorldId !== undefined) {
      if (typeof options.defaultWorldId !== "string" || options.defaultWorldId.length === 0) {
        throw new Error("ShardRouter: defaultWorldId must be a non-empty string when provided");
      }
      if (!this.routes.has(options.defaultWorldId)) {
        throw new Error(
          `ShardRouter: defaultWorldId "${options.defaultWorldId}" is not registered to any shard`,
        );
      }
      defaultWorldId = options.defaultWorldId;
    }

    this.shards = shards;
    this.host = host;
    this.port = options.port;
    this.pathPrefix = pathPrefix;
    this.defaultWorldId = defaultWorldId;
    this.maxBufferedBytes = maxBufferedBytes;
    this.connectTimeoutMs = connectTimeoutMs;
    this.statusProvider = options.statusProvider;
    this.logger = options.logger ?? createLogger("shard-router");
  }

  /** Active proxied WebSocket tunnels. */
  get clientCount(): number {
    return this.tunnels.size;
  }

  async start(): Promise<ShardRouterAddress> {
    if (this.httpServer !== null || this.starting) {
      throw new Error("ShardRouter: already started");
    }
    this.starting = true;
    const server = createServer((req, res) => this.handleHttpRequest(req, res));
    this.httpServer = server;

    server.on("clientError", (_err, socket) => {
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
    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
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
        server.listen({ port: this.port, host: this.host });
      });
    } catch (err) {
      this.starting = false;
      this.httpServer = null;
      try {
        server.close();
      } catch {
        // best effort
      }
      throw err;
    }

    this.starting = false;
    server.on("error", (err: Error) => {
      this.logger.error("shard router http server error", { error: err.message });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      this.httpServer = null;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      throw new Error("ShardRouter: server did not report a TCP address");
    }
    return { host: addr.address, port: addr.port };
  }

  /** Stop accepting new upgrades, destroy active tunnels and close the listener. Idempotent. */
  async close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    const server = this.httpServer;
    if (server === null) return;
    this.httpServer = null;

    const closing = (async () => {
      for (const tunnel of [...this.tunnels.values()]) {
        this.closeTunnel(tunnel, "router closing");
      }
      this.tunnels.clear();
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        try {
          server.closeAllConnections();
        } catch {
          // best effort
        }
      });
    })();
    this.closing = closing;
    try {
      await closing;
    } finally {
      if (this.closing === closing) this.closing = null;
    }
  }

  address(): ShardRouterAddress | null {
    const server = this.httpServer;
    if (server === null) return null;
    const addr = server.address();
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

  /** Static registry plus live tunnel/error counters. */
  status(): ShardRuntimeStatus {
    const worlds: ShardRouteInfo[] = [];
    for (const [worldId, entry] of this.routes) {
      worlds.push({
        worldId,
        shardId: entry.shard.shardId,
        host: entry.shard.host,
        port: entry.shard.port,
      });
    }
    return {
      running: this.httpServer !== null,
      address: this.address(),
      pathPrefix: this.pathPrefix,
      defaultWorldId: this.defaultWorldId ?? null,
      shards: this.shards.map((shard) => {
        const stats = this.stats.get(shard.shardId)!;
        return {
          shardId: shard.shardId,
          host: shard.host,
          port: shard.port,
          worlds: [...shard.worlds],
          activeConnections: stats.activeConnections,
          totalConnections: stats.totalConnections,
          lastError: stats.lastError,
          lastErrorAt: stats.lastErrorAt,
        };
      }),
      worlds,
      activeConnections: this.tunnels.size,
      totalConnections: this.totalConnections,
    };
  }

  // ---------------------------------------------------------------------------
  // HTTP + upgrade routing
  // ---------------------------------------------------------------------------

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    if (res.writableEnded || res.destroyed) return;
    let pathname: string | null = null;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      pathname = null;
    }
    if (req.method === "GET" && pathname === "/health") {
      const payload = {
        ok: true,
        status: "ok",
        ...this.status(),
        ...(this.statusProvider !== undefined ? { supervisor: this.statusProvider() } : {}),
      };
      this.sendJson(res, 200, payload);
      return;
    }
    this.sendJson(res, 404, { error: "not_found" });
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.statusCode = status;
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
        const entry = this.routes.get(worldId);
        if (entry !== undefined) return { worldId: entry.worldId, shard: entry.shard };
      }
      return { error: "unknown_world" };
    }
    if (
      this.defaultWorldId !== undefined &&
      (pathname === "/" || pathname === this.pathPrefix)
    ) {
      const entry = this.routes.get(this.defaultWorldId);
      if (entry !== undefined) return { worldId: entry.worldId, shard: entry.shard };
    }
    return { error: "not_found" };
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {
      // Individual errors are handled by rejection/teardown paths.
    });
    if (this.httpServer === null) {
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

    const upstream = netConnect({ host: route.shard.host, port: route.shard.port });
    const shard = route.shard;
    let connected = false;
    let failed = false;
    const connectTimer = setTimeout(() => {
      if (connected || failed) return;
      failed = true;
      this.recordShardError(shard, `connect timeout to ${shard.host}:${shard.port}`);
      try {
        upstream.destroy();
      } catch {
        // best effort
      }
      this.rejectUpgrade(socket, 502, "upstream_unavailable", "Bad Gateway");
    }, this.connectTimeoutMs);
    connectTimer.unref?.();

    upstream.once("error", (err) => {
      if (connected) {
        this.recordShardError(shard, err.message);
        return;
      }
      if (failed) return;
      failed = true;
      clearTimeout(connectTimer);
      this.recordShardError(shard, err.message);
      try {
        upstream.destroy();
      } catch {
        // best effort
      }
      this.rejectUpgrade(socket, 502, "upstream_unavailable", "Bad Gateway");
    });

    upstream.once("connect", () => {
      if (failed) {
        upstream.destroy();
        return;
      }
      connected = true;
      clearTimeout(connectTimer);
      if (socket.destroyed) {
        upstream.destroy();
        return;
      }
      try {
        upstream.setNoDelay?.(true);
      } catch {
        // best effort
      }
      const headers = this.serializeUpgradeRequest(req);
      try {
        upstream.write(headers);
        if (head.length > 0) upstream.write(head);
      } catch (err) {
        this.recordShardError(shard, err instanceof Error ? err.message : String(err));
        upstream.destroy();
        this.rejectUpgrade(socket, 502, "upstream_unavailable", "Bad Gateway");
        return;
      }

      const tunnel: Tunnel = {
        id: this.nextTunnelId++,
        worldId: route.worldId,
        shardId: shard.shardId,
        client: socket,
        upstream,
        closed: false,
      };
      this.tunnels.set(tunnel.id, tunnel);
      this.totalConnections += 1;
      const stats = this.stats.get(shard.shardId)!;
      stats.activeConnections += 1;
      stats.totalConnections += 1;

      const cleanup = (): void => {
        if (tunnel.closed) return;
        tunnel.closed = true;
        this.tunnels.delete(tunnel.id);
        const current = this.stats.get(shard.shardId);
        if (current !== undefined && current.activeConnections > 0) {
          current.activeConnections -= 1;
        }
      };
      const destroyBoth = (): void => {
        cleanup();
        try {
          if (!upstream.destroyed) upstream.destroy();
        } catch {
          // best effort
        }
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          // best effort
        }
      };
      socket.once("close", () => {
        cleanup();
        try {
          if (!upstream.destroyed && !upstream.writableEnded) upstream.end();
          else if (!upstream.destroyed && !upstream.writable) upstream.destroy();
        } catch {
          // best effort
        }
      });
      upstream.once("close", () => {
        cleanup();
        try {
          if (!socket.destroyed && !socket.writableEnded) socket.end();
          else if (!socket.destroyed && !socket.writable) socket.destroy();
        } catch {
          // best effort
        }
      });
      socket.on("error", () => destroyBoth());
      upstream.on("error", (err) => {
        this.recordShardError(shard, err.message);
        destroyBoth();
      });

      this.forwardStream(socket, upstream, tunnel, "client->shard", destroyBoth);
      this.forwardStream(upstream, socket, tunnel, "shard->client", destroyBoth);
    });
  }

  private serializeUpgradeRequest(req: IncomingMessage): string {
    const rawHeaders = req.rawHeaders;
    let text = `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1\r\n`;
    for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
      text += `${rawHeaders[index]}: ${rawHeaders[index + 1]}\r\n`;
    }
    text += "\r\n";
    return text;
  }

  private forwardStream(
    from: Duplex,
    to: Duplex,
    tunnel: Tunnel,
    direction: string,
    destroyBoth: () => void,
  ): void {
    let ended = false;
    from.on("data", (chunk: Buffer) => {
      if (to.destroyed || tunnel.closed) return;
      if (
        this.maxBufferedBytes > 0 &&
        to.writableLength + chunk.length > this.maxBufferedBytes
      ) {
        this.logger.warn("shard tunnel backpressure limit exceeded; closing connection", {
          tunnelId: tunnel.id,
          worldId: tunnel.worldId,
          shardId: tunnel.shardId,
          direction,
          maxBufferedBytes: this.maxBufferedBytes,
        });
        destroyBoth();
        return;
      }
      const ok = to.write(chunk);
      if (!ok) {
        from.pause();
        to.once("drain", () => {
          if (!from.destroyed && !tunnel.closed) from.resume();
        });
      }
    });
    from.on("end", () => {
      ended = true;
      if (!to.destroyed && !to.writableEnded) to.end();
    });
    from.on("close", () => {
      if (!ended && !to.destroyed) {
        // Abrupt upstream/client close: tear down the other side as well.
        destroyBoth();
      } else if (!to.destroyed && !to.writableEnded) {
        to.end();
      }
    });
    from.on("error", () => destroyBoth());
  }

  private closeTunnel(tunnel: Tunnel, reason: string): void {
    if (tunnel.closed) return;
    tunnel.closed = true;
    this.tunnels.delete(tunnel.id);
    const stats = this.stats.get(tunnel.shardId);
    if (stats !== undefined && stats.activeConnections > 0) {
      stats.activeConnections -= 1;
    }
    void reason;
    try {
      if (!tunnel.upstream.destroyed) tunnel.upstream.destroy();
    } catch {
      // best effort
    }
    try {
      if (!tunnel.client.destroyed) tunnel.client.destroy();
    } catch {
      // best effort
    }
  }

  private recordShardError(shard: ResolvedShard, error: string): void {
    const stats = this.stats.get(shard.shardId);
    if (stats === undefined) return;
    stats.lastError = error.slice(0, 300);
    stats.lastErrorAt = Date.now();
    this.logger.warn("shard upstream error", {
      shardId: shard.shardId,
      host: shard.host,
      port: shard.port,
      error: stats.lastError,
    });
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
}
