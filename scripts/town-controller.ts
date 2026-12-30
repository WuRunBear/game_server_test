/**
 * Example external town resident controller.
 *
 * Connects with an authenticated `controller` session (CONTROLLER_TOKEN /
 * --token), attaches to one resident, polls for time-bounded decision offers
 * and replies with a small validated action (or 2-step plan with --plan).
 * It never receives world write access beyond the `control` command; stale or
 * late offers are handled by the server. Tokens are read from env/arg and are
 * never printed.
 *
 * Usage:
 *   TOWN_CONTROLLER_TOKEN=... pnpm town:controller -- --resident r01 --plan --decisions 1
 *   pnpm town:controller -- --url ws://127.0.0.1:3000 --resident r01 --mode daily
 */
import process from "node:process";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";

interface Cli {
  url: string;
  token: string | undefined;
  residentId: string;
  mode: "continuous" | "daily";
  plan: boolean;
  decisions: number;
  pollMs: number;
  quiet: boolean;
}

function parseArgs(argv: readonly string[]): Cli {
  const env = process.env;
  const cli: Cli = {
    url: env.TOWN_CONTROLLER_URL ?? env.WORLD_URL ?? "ws://127.0.0.1:3000",
    token: env.TOWN_CONTROLLER_TOKEN ?? env.CONTROLLER_TOKEN,
    residentId: env.TOWN_CONTROL_RESIDENT ?? "r01",
    mode: env.TOWN_CONTROL_MODE === "daily" ? "daily" : "continuous",
    plan: env.TOWN_CONTROL_PLAN === "1" || env.TOWN_CONTROL_PLAN === "true",
    decisions: 0,
    pollMs: 1500,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--url") cli.url = next();
    else if (arg === "--token") cli.token = next();
    else if (arg === "--resident") cli.residentId = next();
    else if (arg === "--mode") {
      const mode = next();
      if (mode !== "continuous" && mode !== "daily") throw new Error("--mode must be continuous or daily");
      cli.mode = mode;
    } else if (arg === "--plan") cli.plan = true;
    else if (arg === "--decisions") {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0) throw new Error("--decisions must be an integer >= 0");
      cli.decisions = n;
    } else if (arg === "--poll-ms") {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 100) throw new Error("--poll-ms must be >= 100");
      cli.pollMs = n;
    } else if (arg === "--quiet") cli.quiet = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: town-controller [--url ws://127.0.0.1:3000] [--token TOKEN] [--resident r01] " +
          "[--mode continuous|daily] [--plan] [--decisions N] [--poll-ms 1500] [--quiet]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return cli;
}

function main(): void {
  const cli = parseArgs(process.argv.slice(2));
  if (!cli.token) {
    console.error(
      "town-controller: missing token (set TOWN_CONTROLLER_TOKEN/CONTROLLER_TOKEN or pass --token)",
    );
    process.exit(2);
  }
  const log = (message: string): void => {
    if (!cli.quiet) console.log(`[town-controller] ${message}`);
  };
  const ws = new WebSocket(cli.url);
  let joined = false;
  let attached = false;
  let accepted = 0;
  let pollTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const participantKey = `town-controller-${process.pid}`;

  const send = (message: Record<string, unknown>): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const control = (payload: Record<string, unknown>, requestId: string): void => {
    send({ type: "command", name: "control", payload, requestId });
  };
  const stop = (code = 0): void => {
    if (closed) return;
    closed = true;
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (attached && ws.readyState === WebSocket.OPEN) control({ action: "release" }, "release");
    try {
      ws.close(1000, "controller done");
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(code), 100);
  };

  ws.on("open", () => {
    send({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey,
      token: cli.token,
      deltaComponents: true,
    });
  });
  ws.on("error", (error) => {
    console.error(`[town-controller] websocket error: ${error instanceof Error ? error.message : String(error)}`);
    stop(1);
  });
  ws.on("close", (code, reason) => {
    if (!closed) {
      console.error(`[town-controller] closed (${code}${reason.length ? ` ${reason.toString()}` : ""})`);
      stop(code === 1000 ? 0 : 1);
    }
  });
  ws.on("message", (raw) => {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, any>;
    } catch {
      return;
    }
    if (msg.type === "welcome") {
      joined = true;
      log(`joined as ${String(msg.participantKey)} (entity ${msg.entityId ?? "none"})`);
      control({ action: "attach", residentId: cli.residentId, mode: cli.mode }, "attach");
      return;
    }
    if (msg.type === "reject" || (msg.type === "error" && msg.code === "forbidden")) {
      console.error(`[town-controller] join/command refused: ${String(msg.reason ?? msg.code ?? "unknown")}`);
      stop(1);
      return;
    }
    if (msg.type !== "state" || !Array.isArray(msg.events)) return;
    for (const event of msg.events) {
      if (!event || event.name !== "control" || !event.payload || typeof event.payload !== "object") continue;
      const p = event.payload as Record<string, any>;
      if (p.action === "attach") {
        if (p.ok === true) {
          attached = true;
          log(`attached to ${String(p.residentId)} (${String(p.mode)})`);
          if (pollTimer !== undefined) clearInterval(pollTimer);
          pollTimer = setInterval(() => {
            if (attached && ws.readyState === WebSocket.OPEN) control({ action: "poll" }, "poll");
          }, cli.pollMs);
          control({ action: "poll" }, "poll");
        } else {
          console.error(`[town-controller] attach rejected: ${String(p.reason)}`);
          stop(1);
        }
      } else if (p.action === "offer") {
        const offerId = String(p.offerId);
        const observation = p.observation as Record<string, any> | undefined;
        const residentName = observation?.resident?.name ?? p.residentName ?? p.residentId;
        const answer = cli.plan
          ? {
              goal: "controller: visit plaza then wait",
              action: "go_to",
              target: "plaza",
              reason: "external controller plan",
              plan: [
                { action: "go_to", target: "plaza", reason: "head to plaza" },
                { action: "wait", target: null, reason: "pause at plaza" },
              ],
            }
          : { action: "go_to", target: "plaza", reason: "external controller visit" };
        log(`offer ${offerId} for ${String(residentName)} (deadline ${p.deadlineTick})`);
        control({ action: "decide", offerId, answer }, "decide");
      } else if (p.action === "decision_result") {
        if (p.ok === true) {
          accepted += 1;
          log(`accepted ${String(p.offerId)} -> ${String(p.applied?.action)} ${String(p.applied?.target ?? "")} (decisions ${accepted})`);
          if (cli.decisions > 0 && accepted >= cli.decisions) stop(0);
        } else {
          log(`decision rejected: ${String(p.reason)} ${String(p.error ?? "")}`.trim());
        }
      } else if (p.action === "idle") {
        // Waiting for the next scheduled offer.
      }
    }
  });

  process.once("SIGINT", () => stop(0));
  process.once("SIGTERM", () => stop(0));
  if (!joined) {
    setTimeout(() => {
      if (!joined) {
        console.error("[town-controller] timed out waiting for welcome");
        stop(1);
      }
    }, 10_000).unref();
  }
}

main();
