/**
 * Tiny manual smoke client: connects, joins the demo world, moves right for a
 * moment and prints incoming state/events. Usage:
 *   pnpm tsx scripts/smoke-client.ts [ws://127.0.0.1:3000] [participantKey]
 */
import WebSocket from "ws";

const url = process.argv[2] ?? "ws://127.0.0.1:3000";
const participantKey = process.argv[3] ?? `smoke-${Date.now()}`;

const ws = new WebSocket(url);
let tickSent = 0;

ws.on("open", () => {
  console.log("connected", url);
  ws.send(JSON.stringify({ type: "hello", protocol: 2, participantKey }));
});

ws.on("message", (data) => {
  const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
  if (msg.type === "welcome") {
    console.log("welcome", msg);
    ws.send(JSON.stringify({ type: "command", name: "move", payload: { dx: 1, dy: 0 } }));
    tickSent += 1;
  } else if (msg.type === "state") {
    const upsert = msg.upsert as Record<string, unknown>;
    const events = msg.events as unknown[] | undefined;
    console.log(
      `state tick=${msg.tick} full=${msg.full === true} upsert=${Object.keys(upsert).length} remove=${(msg.remove as unknown[]).length}` +
        (events?.length ? ` events=${JSON.stringify(events)}` : ""),
    );
  } else if (msg.type === "pong") {
    console.log("pong", msg);
  } else {
    console.log("message", msg);
  }
});

ws.on("error", (err) => {
  console.error("ws error", err.message);
  process.exitCode = 1;
});

ws.on("close", (code, reason) => {
  console.log("closed", code, reason.toString());
});

setTimeout(() => {
  ws.close(1000, "smoke done");
}, 2000);
