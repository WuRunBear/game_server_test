import { WebSocket } from "ws";
import { createAdvisor, loopbackUrl, type AdvisorOptions } from "./advisor.js";

interface RangerOptions extends AdvisorOptions {
  server: string;
  worldId: string;
  key: string;
}

const actor = "ranger-1";

export function startRanger(options: RangerOptions): () => void {
  const { worldId, key } = options;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(worldId)) throw new Error("Invalid WORLD_ID");
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw new Error("RANGER_KEY must match [A-Za-z0-9_-]{32,128}");
  const endpoint = loopbackUrl(options.server, "ws");
  const advise = createAdvisor(options);
  let socket: WebSocket;
  let pending: AbortController | undefined;
  let retry: NodeJS.Timeout | undefined;
  let backoff = 250;
  let stopped = false;

  function connect() {
    const ws = new WebSocket(endpoint, { handshakeTimeout: 5000, followRedirects: false, maxPayload: 65536 });
    socket = ws;
    let controlled = false;
    let current: string | undefined;

    ws.on("open", () => ws.send(JSON.stringify({ type: "control", actor, worldId, key })));
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      pending?.abort();
      if (stopped) return;
      console.warn("Ranger disconnected, reconnecting in %d ms", backoff);
      retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 5000);
    });
    ws.on("message", (data, binary) => {
      if (binary || stopped || ws.readyState !== WebSocket.OPEN) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      const { type, id, code, view } = msg;
      if (type === "error") {
        console.warn(code === "control_rejected" ? "Ranger control rejected" : "Ranger protocol error");
        return ws.terminate();
      }
      if (type === "controlled" && msg.actor === actor) {
        controlled = true;
        backoff = 250;
        console.log("Ranger connected");
        return;
      }
      if (!controlled || typeof id !== "string") return;
      if (type === "cancel" && id === current && pending) {
        pending.abort();
        pending = undefined;
        console.log("Ranger decision cancelled");
      } else if (type === "decision_result") {
        // A replacement request can arrive just before the previous decision's stale result.
        if (code === "accepted" || code === "rejected" || code === "stale") console.log("Ranger decision %s", code);
      } else if (type === "decision" && id !== current && view && typeof view === "object" && !Array.isArray(view)) {
        current = id;
        pending?.abort();
        pending = new AbortController();
        const { signal } = pending;
        void advise(view, signal).then(answer => {
          if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
          pending = undefined;
          if (typeof answer === "string") return console.warn("Ranger model %s", answer);
          const text = JSON.stringify({ type: "decide", id, answer });
          if (Buffer.byteLength(text) > 4096) return console.warn("Ranger decision too large");
          ws.send(text);
        }).catch(() => console.warn("Ranger decision failed"));
      }
    });
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    pending?.abort();
    socket.terminate();
  };
}
