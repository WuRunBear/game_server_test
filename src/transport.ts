import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { Gateway, Move, Snapshot } from "./contracts.js";

const MAX_MESSAGE_BYTES = 4096;
const MAX_QUEUED_BYTES = 1024 * 1024;

type Message = { type: "join"; token: string | undefined } | { type: "move"; input: Move };

function parseMessage(text: string): Message | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;

  const { type, token, seq, x, y } = value as Record<string, unknown>;
  const fields = Object.keys(value).length;
  if (type === "join") {
    if (fields === 1 && token === undefined) return { type, token };
    if (fields === 2 && typeof token === "string") return { type, token };
  }
  if (type === "move" && fields === 4 &&
      typeof seq === "number" && typeof x === "number" && typeof y === "number") {
    return { type, input: { seq, x, y } };
  }
  return undefined;
}

function send(socket: WebSocket, text: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_QUEUED_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(text);
}

export async function listen(gateway: Gateway, options: { host: string; port: number }) {
  const http = createServer((_req, res) => res.writeHead(426, { Upgrade: "websocket" }).end());
  const server = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES });
  const sessions = new Map<WebSocket, string>();

  function detach(socket: WebSocket): void {
    const id = sessions.get(socket);
    if (id === undefined) return;
    sessions.delete(socket);
    gateway.disconnect(id);
  }

  server.on("connection", (socket) => {
    const fail = (code: string) => send(socket, JSON.stringify({ type: "error", code }));
    socket.on("error", () => detach(socket));
    socket.on("close", () => detach(socket));
    socket.on("message", (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const message = binary ? undefined : parseMessage(data.toString());
      if (!message) return fail("invalid_message");
      const id = sessions.get(socket);

      try {
        if (message.type === "join") {
          if (id !== undefined) return fail("already_joined");
          let identity;
          try {
            identity = gateway.connect(message.token);
          } catch {
            return fail("join_rejected");
          }
          const { playerId, token } = identity;
          sessions.set(socket, playerId);
          send(socket, JSON.stringify({ type: "welcome", playerId, token, snapshot: gateway.snapshot() }));
          return;
        }
        if (id === undefined) return fail("not_joined");
        if (!gateway.move(id, message.input)) fail("move_rejected");
      } catch {
        fail("internal_error");
        socket.close(1011);
      }
    });
  });

  http.listen(options.port, options.host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    publish(snapshot: Snapshot): void {
      if (!sessions.size) return;
      const text = JSON.stringify({ type: "state", snapshot });
      for (const socket of sessions.keys()) send(socket, text);
    },
    close(): Promise<void> {
      return closing ??= new Promise<void>((resolve, reject) => {
        server.close();
        http.close((error) => error ? reject(error) : resolve());
        // Incomplete HTTP upgrades aren't tracked as WebSocket clients.
        http.closeAllConnections();
        for (const socket of server.clients) {
          socket.terminate();
          detach(socket);
        }
      });
    },
  };
}
