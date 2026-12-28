import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { Action, Gateway, Move, Snapshot } from "./contracts.js";
import { authorized, decisions, type Control } from "./control.js";
import { DeltaStream } from "./delta.js";

const MAX_MESSAGE_BYTES = 4096;
const MAX_QUEUED_BYTES = 1024 * 1024;
const PING_MS = 5_000;
const JOIN_TIMEOUT_MS = 15_000;

type Message =
  | { type: "control"; input: Record<string, unknown> }
  | { type: "decide"; id: string; answer: unknown }
  | { type: "join"; token?: string; worldId?: string; gameId?: string; sync?: "delta" }
  | { type: "move"; input: Move }
  | { type: "act"; input: Action };

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function parseMessage(text: string): Message | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;

  const packet = value as Record<string, unknown>;
  const { type, token, worldId, gameId, sync, seq, x, y, name, target, item } = packet;
  const fields = Object.keys(value).length;
  if (type === "control") return { type, input: packet };
  if (type === "decide" && fields === 3 && typeof packet.id === "string" && Object.hasOwn(packet, "answer")) {
    return { type, id: packet.id, answer: packet.answer };
  }
  if (type === "join") {
    if (token !== undefined && typeof token !== "string") return undefined;
    if (worldId !== undefined && !isIdentifier(worldId)) return undefined;
    if (gameId !== undefined && !isIdentifier(gameId)) return undefined;
    if (sync !== undefined && sync !== "delta") return undefined;
    const message: Message = {
      type, ...(token !== undefined && { token }), ...(worldId && { worldId }), ...(gameId && { gameId }),
      ...(sync && { sync }),
    };
    return fields === Object.keys(message).length ? message : undefined;
  }
  if ((type === "move" || type === "toward") && fields === 4 &&
      typeof seq === "number" && typeof x === "number" && typeof y === "number") {
    return { type: "move", input: { seq, x, y, ...(type === "toward" && { toward: true }) } };
  }
  if (type === "act" && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 && isIdentifier(name)) {
    if (target !== undefined && !isIdentifier(target)) return undefined;
    if (item !== undefined && !isIdentifier(item)) return undefined;
    const input: Action = { seq, name, ...(target && { target }), ...(item && { item }) };
    if (fields === 1 + Object.keys(input).length) return { type, input };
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

function internalError(socket: WebSocket): void {
  send(socket, JSON.stringify({ type: "error", code: "internal_error" }));
  socket.close(1011);
}

export async function listen(gateway: Gateway, options: { host: string; port: number },
  endpoint?: { worldId: string; control: Control }) {
  const http = createServer((_req, res) => res.writeHead(426, { Upgrade: "websocket" }).end());
  const server = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES });
  const sessions = new Map<WebSocket, { id: string; stream: DeltaStream | undefined }>();
  const heartbeats = new Map<WebSocket, NodeJS.Timeout>();
  let controller: { socket: WebSocket; channel: ReturnType<typeof decisions> } | undefined;

  function project(id: string, snapshot: Snapshot) {
    return gateway.project ? gateway.project(id, snapshot) : snapshot;
  }

  function detach(socket: WebSocket): void {
    if (controller?.socket === socket) controller = undefined;
    clearInterval(heartbeats.get(socket));
    heartbeats.delete(socket);
    const session = sessions.get(socket);
    if (!session) return;
    sessions.delete(socket);
    gateway.disconnect(session.id);
  }

  server.on("connection", (socket) => {
    const fail = (code: string) => send(socket, JSON.stringify({ type: "error", code }));
    let role: "control" | "player" | undefined;
    let unanswered = 0;
    let joinTimeLeft = JOIN_TIMEOUT_MS;
    heartbeats.set(socket, setInterval(() => {
      if (!sessions.has(socket) && controller?.socket !== socket) joinTimeLeft -= PING_MS;
      if (socket.readyState !== WebSocket.OPEN || unanswered >= 2 || joinTimeLeft <= 0) {
        socket.terminate();
        detach(socket);
        return;
      }
      unanswered++;
      socket.ping();
    }, PING_MS));
    socket.on("pong", () => { unanswered = 0; });
    socket.on("error", () => detach(socket));
    socket.on("close", () => detach(socket));
    socket.on("message", (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const message = binary ? undefined : parseMessage(data.toString());
      const initial = role === undefined;
      role ??= message?.type === "control" ? "control" : "player";
      if (!message) return fail("invalid_message");
      const id = sessions.get(socket)?.id;

      try {
        if (message.type === "control") {
          if (!initial || controller || !endpoint || !authorized(endpoint.worldId, endpoint.control, message.input)) {
            return fail("control_rejected");
          }
          const emit = (packet: object) => send(socket, JSON.stringify(packet));
          const channel = decisions(endpoint.control, emit);
          controller = { socket, channel };
          emit({ type: "controlled", actor: endpoint.control.actor });
          return channel.poll();
        }
        if (message.type === "decide") {
          if (controller?.socket !== socket) return fail("control_rejected");
          return controller.channel.decide(message.id, message.answer);
        }
        if (role === "control") return fail("control_rejected");
        if (message.type === "join") {
          if (id !== undefined) return fail("already_joined");
          if (message.worldId || message.gameId) {
            const { worldId, game } = gateway.snapshot();
            if ((message.worldId && message.worldId !== worldId) ||
                (message.gameId && message.gameId !== game?.id)) return fail("world_mismatch");
          }
          let identity;
          try {
            identity = gateway.connect(message.token);
          } catch {
            return fail("join_rejected");
          }
          const { playerId, token } = identity;
          const stream = message.sync === "delta" ? new DeltaStream() : undefined;
          sessions.set(socket, { id: playerId, stream });
          const snapshot = project(playerId, gateway.snapshot());
          const self = gateway.personal(playerId);
          stream?.reset(snapshot, self);
          send(socket, JSON.stringify({ type: "welcome", playerId, token, snapshot, self }));
          return;
        }
        if (id === undefined) return fail("not_joined");
        if (message.type === "act") {
          const { seq } = message.input;
          const { code, tick } = gateway.act(id, message.input);
          return send(socket, JSON.stringify({ type: "result", seq, code, tick }));
        }
        if (!gateway.move(id, message.input)) fail("move_rejected");
      } catch {
        internalError(socket);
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
    get hasSubscribers() { return sessions.size > 0; },
    pollControl(): void {
      if (controller?.socket.readyState !== WebSocket.OPEN) return;
      const { socket, channel } = controller;
      try {
        channel.poll();
      } catch {
        internalError(socket);
      }
    },
    publish(snapshot: Snapshot): void {
      if (!sessions.size) return;
      const state = { type: "state", snapshot };
      let shared: string | undefined;
      for (const [socket, { id, stream }] of sessions) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        try {
          const visible = project(id, snapshot);
          const self = gateway.personal(id);
          if (stream) {
            send(socket, stream.encode(visible, self));
          } else if (self === undefined && visible === snapshot) {
            shared ??= JSON.stringify(state);
            send(socket, shared);
          } else {
            send(socket, JSON.stringify({ type: "state", snapshot: visible, self }));
          }
        } catch {
          internalError(socket);
        }
      }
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
