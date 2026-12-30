/**
 * WebSocket gateway: the only place that knows about sockets/frames.
 * It wraps each socket in a ClientConnection and forwards text frames to the
 * transport-neutral WorldServer.
 */
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { createLogger, type Logger } from "../core/logger.js";
import { DEFAULT_MAX_MESSAGE_BYTES } from "../protocol/messages.js";
import {
  DEFAULT_MAX_BUFFERED_BYTES,
  sendWithBackpressure,
} from "./backpressure.js";
import type { ClientConnection } from "./connection.js";
import type { WorldServer } from "./world-server.js";

export interface WsGatewayOptions {
  server: WorldServer;
  /** TCP port; 0 asks the OS for an ephemeral port (useful in tests). */
  port: number;
  host?: string;
  /** WebSocket path filter (optional). */
  path?: string;
  /** Maximum inbound frame size enforced by ws (default 65536). */
  maxPayloadBytes?: number;
  /** Maximum concurrent sockets; 0 means unlimited (default 0). */
  maxConnections?: number;
  /** Protocol-level heartbeat interval in ms; 0 disables (default 30000). */
  heartbeatIntervalMs?: number;
  /** Outbound buffered bytes per socket before termination; integer >= 0, 0 disables (default 2097152). */
  maxBufferedBytes?: number;
  logger?: Logger;
}

export interface WsGatewayAddress {
  host: string;
  port: number;
}

export function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

interface TrackedSocket {
  connection: ClientConnection;
  alive: boolean;
  detached: boolean;
}

export class WsGateway {
  private readonly server: WorldServer;
  private readonly host: string;
  private readonly port: number;
  private readonly path?: string;
  private readonly maxPayloadBytes: number;
  private readonly maxConnections: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxBufferedBytes: number;
  private readonly logger: Logger;
  private wss: WebSocketServer | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private nextConnId = 1;
  private readonly sockets = new Map<WebSocket, TrackedSocket>();

  constructor(options: WsGatewayOptions) {
    if (options === null || typeof options !== "object" || !options.server) {
      throw new Error("WsGateway: options.server is required");
    }
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new Error(`WsGateway: port must be an integer in [0, 65535], got ${String(options.port)}`);
    }
    this.server = options.server;
    this.host = options.host ?? "0.0.0.0";
    this.port = options.port;
    this.path = options.path;
    const maxPayload = options.maxPayloadBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    if (!Number.isInteger(maxPayload) || maxPayload <= 0) {
      throw new Error(`WsGateway: maxPayloadBytes must be a positive integer, got ${String(maxPayload)}`);
    }
    this.maxPayloadBytes = maxPayload;
    const maxConnections = options.maxConnections ?? 0;
    if (!Number.isInteger(maxConnections) || maxConnections < 0) {
      throw new Error(
        `WsGateway: maxConnections must be an integer >= 0, got ${String(maxConnections)}`,
      );
    }
    this.maxConnections = maxConnections;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30000;
    if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 0) {
      throw new Error(
        `WsGateway: heartbeatIntervalMs must be an integer >= 0 (0 disables), got ${String(heartbeatIntervalMs)}`,
      );
    }
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    if (!Number.isInteger(maxBufferedBytes) || maxBufferedBytes < 0) {
      throw new Error(
        `WsGateway: maxBufferedBytes must be an integer >= 0 (0 disables), got ${String(maxBufferedBytes)}`,
      );
    }
    this.maxBufferedBytes = maxBufferedBytes;
    this.logger = options.logger ?? createLogger("ws-gateway");
  }

  /** Number of tracked client sockets attached to the gateway. */
  get clientCount(): number {
    return this.sockets.size;
  }

  /** Begin listening. Resolves with the bound address (port 0 -> actual port). */
  async start(): Promise<WsGatewayAddress> {
    if (this.wss) throw new Error("WsGateway: already started");
    const wss = new WebSocketServer({
      port: this.port,
      host: this.host,
      maxPayload: this.maxPayloadBytes,
      // Browsers/ws clients negotiate permessage-deflate by default; compressing
      // large state frames cuts wire traffic substantially on slow links.
      perMessageDeflate: { threshold: 1024 },
      ...(this.path !== undefined ? { path: this.path } : {}),
    });
    this.wss = wss;

    wss.on("connection", (ws) => this.onConnection(ws));
    wss.on("close", () => {
      this.stopHeartbeat();
      if (this.wss === wss) this.wss = null;
    });

    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        wss.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        wss.off("listening", onListening);
        reject(err);
      };
      wss.once("listening", onListening);
      wss.once("error", onError);
    });

    const addr = wss.address() as AddressInfo | string | null;
    if (!addr || typeof addr === "string") {
      throw new Error("WsGateway: server did not report a TCP address");
    }
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => this.heartbeatTick(), this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }
    return { host: addr.address, port: addr.port };
  }

  /** Stop accepting clients, close/terminate all sockets and wait for shutdown. */
  async close(): Promise<void> {
    const wss = this.wss;
    if (!wss) return;
    this.wss = null;
    this.stopHeartbeat();
    for (const ws of this.sockets.keys()) {
      try {
        ws.terminate();
      } catch {
        // best effort
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    this.sockets.clear();
  }

  /** Bound address, or null when not listening. */
  address(): WsGatewayAddress | null {
    if (!this.wss) return null;
    const addr = this.wss.address() as AddressInfo | string | null;
    if (!addr || typeof addr === "string") return null;
    return { host: addr.address, port: addr.port };
  }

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

  private onConnection(ws: WebSocket): void {
    if (this.maxConnections > 0 && this.sockets.size >= this.maxConnections) {
      this.logger.warn("rejecting websocket connection: maxConnections reached", {
        maxConnections: this.maxConnections,
      });
      ws.on("error", (err) => {
        this.logger.warn("websocket rejected client error", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      try {
        ws.close(1013, "try again later");
      } catch {
        ws.terminate();
      }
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
    const tracked: TrackedSocket = { connection, alive: true, detached: false };
    this.sockets.set(ws, tracked);
    this.server.attachConnection(connection);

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
        this.server.handleRawMessage(connection, frame);
      } catch (err) {
        this.logger.error("unhandled error while processing client message", {
          connectionId: id,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });

    ws.on("close", () => {
      if (tracked.detached) return;
      tracked.detached = true;
      this.sockets.delete(ws);
      try {
        this.server.detachConnection(connection);
      } catch (err) {
        this.logger.error("error during detach", {
          connectionId: id,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });

    ws.on("error", (err) => {
      this.logger.warn("websocket client error", {
        connectionId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}
