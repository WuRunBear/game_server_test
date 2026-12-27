/**
 * WebSocket gateway: the only place that knows about sockets/frames.
 * It wraps each socket in a ClientConnection and forwards text frames to the
 * transport-neutral WorldServer.
 */
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { createLogger, type Logger } from "../core/logger.js";
import { DEFAULT_MAX_MESSAGE_BYTES } from "../protocol/messages.js";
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
  logger?: Logger;
}

export interface WsGatewayAddress {
  host: string;
  port: number;
}

export class WsGateway {
  private readonly server: WorldServer;
  private readonly host: string;
  private readonly port: number;
  private readonly path?: string;
  private readonly maxPayloadBytes: number;
  private readonly logger: Logger;
  private wss: WebSocketServer | null = null;
  private nextConnId = 1;
  private readonly sockets = new Map<WebSocket, ClientConnection>();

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
    this.logger = options.logger ?? createLogger("ws-gateway");
  }

  /** Begin listening. Resolves with the bound address (port 0 -> actual port). */
  async start(): Promise<WsGatewayAddress> {
    if (this.wss) throw new Error("WsGateway: already started");
    const wss = new WebSocketServer({
      port: this.port,
      host: this.host,
      maxPayload: this.maxPayloadBytes,
      ...(this.path !== undefined ? { path: this.path } : {}),
    });
    this.wss = wss;

    wss.on("connection", (ws) => this.onConnection(ws));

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
    return { host: addr.address, port: addr.port };
  }

  /** Stop accepting clients, close/terminate all sockets and wait for shutdown. */
  async close(): Promise<void> {
    const wss = this.wss;
    if (!wss) return;
    this.wss = null;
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

  private onConnection(ws: WebSocket): void {
    const id = `c${this.nextConnId++}`;
    const connection: ClientConnection = {
      id,
      send: (raw: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(raw);
        }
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
    this.sockets.set(ws, connection);
    this.server.attachConnection(connection);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        connection.close(1003, "text frames only");
        return;
      }
      const raw = typeof data === "string" ? data : data.toString("utf8");
      try {
        this.server.handleRawMessage(connection, raw);
      } catch (err) {
        this.logger.error("unhandled error while processing client message", {
          connectionId: id,
          error: err instanceof Error ? err.stack : String(err),
        });
      }
    });

    ws.on("close", () => {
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
