/**
 * Manual WebSocket load/stress tool for the persistent world server.
 * Not part of the vitest suite; run with tsx against a running server:
 *
 *   pnpm tsx scripts/load-test.ts [ws://127.0.0.1:3000] [options]
 *
 * URL / world selection:
 *   --url <ws-url>            or first positional arg (default ws://127.0.0.1:3000)
 *   --world-id <id>           optional multi-world id; target URL becomes
 *                             <url>/worlds/<encodeURIComponent(worldId)>
 *
 * Load shape:
 *   --clients <1..1000>       concurrent clients (default 20)
 *   --duration <1..3600>      run duration in seconds (default 10)
 *   --command-hz <0..1000>    commands/sec per joined client; 0 disables (default 2)
 *   --command-name <name>     command name (default "move")
 *   --command-payload <json>  command payload JSON (default {"dx":1,"dy":0})
 *   --participant-prefix <s>  participant key prefix (default "load");
 *                             key = `${prefix}-${i}-${randomSuffix}`
 *   --auth-token <token>      optional hello token (prefer AUTH_TOKEN env to
 *                             keep secrets out of shell history)
 *   --protocol <n>            protocol version (default PROTOCOL_VERSION)
 *   --json                    print the summary as JSON instead of text
 *   -h, --help                show this help and exit
 *
 * The same options can be supplied via environment variables (argv flags
 * override env, env overrides defaults):
 *   URL, WORLD_ID, CLIENTS, DURATION_SEC, COMMAND_HZ, COMMAND_NAME,
 *   COMMAND_PAYLOAD, PARTICIPANT_PREFIX, AUTH_TOKEN, PROTOCOL_VERSION, JSON
 *
 * Behavior:
 *   Connects all clients in parallel, sends hello with a unique participantKey
 *   (and token when configured), and once a client receives welcome sends
 *   `command` frames at COMMAND_HZ with requestId `req-<i>-<n>`. Runs until
 *   DURATION_SEC elapses, all sockets close early, or SIGINT is received, then
 *   closes every socket (with a termination timeout) and prints a summary.
 *   AUTH_TOKEN is never logged or included in the summary.
 *
 * Exit codes:
 *   0  at least one client connected and joined (received welcome), even if
 *      some clients failed, were rejected, or saw protocol/command errors
 *      (intentional overload is allowed for a load test)
 *   1  no client managed to connect and join (e.g. server unreachable or all
 *      rejected); an unexpected runtime failure also exits 1
 *   2  invalid CLI arguments / COMMAND_PAYLOAD JSON
 */
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";

const USAGE = `Usage: pnpm tsx scripts/load-test.ts [ws-url] [options]

Options:
  --url <ws-url>            WebSocket URL (default ws://127.0.0.1:3000)
  --world-id <id>           Multi-world target (/worlds/<id> is appended)
  --clients <1..1000>       Concurrent clients (default 20)
  --duration <1..3600>      Duration in seconds (default 10)
  --command-hz <0..1000>    Commands/sec per joined client, 0 disables (default 2)
  --command-name <name>     Command name (default move)
  --command-payload <json>  Command payload JSON (default {"dx":1,"dy":0})
  --participant-prefix <s>  Participant key prefix (default load)
  --auth-token <token>      Optional hello token (or set AUTH_TOKEN)
  --protocol <n>            Protocol version (default ${PROTOCOL_VERSION})
  --json                    Print summary as JSON
  -h, --help                Show this help

Environment variables: URL, WORLD_ID, CLIENTS, DURATION_SEC, COMMAND_HZ,
COMMAND_NAME, COMMAND_PAYLOAD, PARTICIPANT_PREFIX, AUTH_TOKEN,
PROTOCOL_VERSION, JSON. CLI flags override environment variables.

Exit codes: 0 = at least one client connected+welcomed; 1 = none joined or
runtime failure; 2 = invalid arguments.`;

class UsageError extends Error {}

interface LoadOptions {
  url: string;
  worldId?: string;
  clients: number;
  durationSec: number;
  commandHz: number;
  commandName: string;
  commandPayload: unknown;
  participantPrefix: string;
  authToken?: string;
  protocol: number;
  json: boolean;
}

type StopReason = "duration" | "sigint" | "all_closed";

interface ClientStats {
  index: number;
  participantKey: string;
  ws: WebSocket;
  opened: boolean;
  welcomed: boolean;
  rejected: boolean;
  rejectedReason?: string;
  closed: boolean;
  connectStartedAt: number;
  welcomedAt?: number;
  closedAt?: number;
  closeCode?: number;
  messagesSent: number;
  messagesReceived: number;
  bytesIn: number;
  bytesOut: number;
  commandsSent: number;
  commandSeq: number;
  stateMessages: number;
  stateUpserts: number;
  stateRemoves: number;
  commandResultsOk: number;
  commandResultsError: number;
  commandErrorCodes: Record<string, number>;
  errorMessages: number;
  errorCodes: Record<string, number>;
  protocolErrors: number;
  connectionErrors: number;
  messagesByType: Record<string, number>;
}

interface LoadSummary {
  url: string;
  worldId: string | null;
  protocol: number;
  stopReason: StopReason;
  clientsRequested: number;
  clientsConnected: number;
  clientsWelcomed: number;
  clientsRejected: number;
  clientsClosed: number;
  rejectedReasons: Record<string, number>;
  requestedDurationSec: number;
  actualDurationSec: number;
  commandName: string;
  commandHz: number;
  commandsSent: number;
  messagesSent: number;
  messagesReceived: number;
  bytesIn: number;
  bytesOut: number;
  messagesPerSec: number;
  stateMessages: number;
  stateUpserts: number;
  stateRemoves: number;
  stateMessagesPerSec: number;
  commandResultsOk: number;
  commandResultsError: number;
  commandErrorsByCode: Record<string, number>;
  errorMessages: number;
  errorCodes: Record<string, number>;
  connectionErrors: number;
  protocolErrors: number;
  messagesByType: Record<string, number>;
  errorSamples: string[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function parseIntInRange(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new UsageError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${name} must be an integer in [${min}, ${max}], got ${raw}`);
  }
  return value;
}

function parseNumberInRange(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new UsageError(`${name} must be a number in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseBoolean(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new UsageError(`${name} must be a boolean (true/false/1/0), got ${JSON.stringify(raw)}`);
}

function validateWsUrl(raw: string): void {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UsageError(`URL is not a valid URL: ${JSON.stringify(raw)}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new UsageError(`URL must use ws:// or wss://, got ${JSON.stringify(raw)}`);
  }
}

const FLAG_TO_KEY: Record<string, string> = {
  "--url": "url",
  "--world-id": "worldId",
  "--clients": "clients",
  "--duration": "durationSec",
  "--duration-sec": "durationSec",
  "--command-hz": "commandHz",
  "--command-name": "commandName",
  "--command-payload": "commandPayload",
  "--participant-prefix": "participantPrefix",
  "--auth-token": "authToken",
  "--protocol": "protocol",
};

function parseOptions(argv: string[], env: NodeJS.ProcessEnv): LoadOptions | "help" {
  const values: Record<string, string | undefined> = {
    url: envString(env, "URL"),
    worldId: envString(env, "WORLD_ID"),
    clients: envString(env, "CLIENTS"),
    durationSec: envString(env, "DURATION_SEC"),
    commandHz: envString(env, "COMMAND_HZ"),
    commandName: envString(env, "COMMAND_NAME"),
    commandPayload: envString(env, "COMMAND_PAYLOAD"),
    participantPrefix: envString(env, "PARTICIPANT_PREFIX"),
    authToken: envString(env, "AUTH_TOKEN"),
    protocol: envString(env, "PROTOCOL_VERSION"),
    json: envString(env, "JSON"),
  };

  let positionalUrl: string | undefined;
  let sawUrlFlag = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") return "help";
    if (arg === "--json") {
      values.json = "true";
      continue;
    }
    if (arg.startsWith("-")) {
      let flag = arg;
      let inlineValue: string | undefined;
      const equals = arg.indexOf("=");
      if (equals > 0) {
        flag = arg.slice(0, equals);
        inlineValue = arg.slice(equals + 1);
      }
      const key = FLAG_TO_KEY[flag];
      if (key === undefined) {
        throw new UsageError(`Unknown option ${flag} (try --help)`);
      }
      let value: string | undefined = inlineValue;
      if (value === undefined) {
        i += 1;
        value = argv[i];
        if (value === undefined) {
          throw new UsageError(`Option ${flag} requires a value`);
        }
      }
      if (flag === "--url") sawUrlFlag = true;
      values[key] = value;
      continue;
    }
    if (positionalUrl !== undefined) {
      throw new UsageError(`Unexpected extra argument ${JSON.stringify(arg)}`);
    }
    positionalUrl = arg;
  }
  if (positionalUrl !== undefined) {
    if (sawUrlFlag) {
      throw new UsageError("URL provided both as --url and as a positional argument");
    }
    values.url = positionalUrl;
  }

  const url = values.url ?? "ws://127.0.0.1:3000";
  validateWsUrl(url);
  const clients = parseIntInRange("CLIENTS", values.clients, 20, 1, 1000);
  const durationSec = parseIntInRange("DURATION_SEC", values.durationSec, 10, 1, 3600);
  const commandHz = parseNumberInRange("COMMAND_HZ", values.commandHz, 2, 0, 1000);
  const commandName = values.commandName ?? "move";
  if (commandName.length === 0) {
    throw new UsageError("COMMAND_NAME must be a non-empty string");
  }
  const rawPayload = values.commandPayload ?? '{"dx":1,"dy":0}';
  let commandPayload: unknown;
  try {
    commandPayload = JSON.parse(rawPayload);
  } catch (error) {
    throw new UsageError(`COMMAND_PAYLOAD must be valid JSON: ${describeError(error)}`);
  }
  const participantPrefix = values.participantPrefix ?? "load";
  if (participantPrefix.length === 0) {
    throw new UsageError("PARTICIPANT_PREFIX must be a non-empty string");
  }
  if (participantPrefix.length > 100) {
    throw new UsageError("PARTICIPANT_PREFIX must be at most 100 characters");
  }
  const authToken = values.authToken;
  if (authToken !== undefined && authToken.length === 0) {
    throw new UsageError("AUTH_TOKEN must not be empty when provided");
  }
  const protocol = parseIntInRange("PROTOCOL_VERSION", values.protocol, PROTOCOL_VERSION, 1, 1_000_000);
  const json = parseBoolean("JSON", values.json, false);
  const worldId = values.worldId !== undefined && values.worldId.length > 0 ? values.worldId : undefined;

  return {
    url,
    ...(worldId !== undefined ? { worldId } : {}),
    clients,
    durationSec,
    commandHz,
    commandName,
    commandPayload,
    participantPrefix,
    ...(authToken !== undefined ? { authToken } : {}),
    protocol,
    json,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatSummary(summary: LoadSummary): string {
  const lines: string[] = [
    "load-test summary",
    `  url: ${summary.url}`,
    `  worldId: ${summary.worldId ?? "-"}`,
    `  protocol: ${summary.protocol}`,
    `  stopReason: ${summary.stopReason}`,
    `  clients: requested=${summary.clientsRequested} connected=${summary.clientsConnected} welcomed=${summary.clientsWelcomed} rejected=${summary.clientsRejected} closed=${summary.clientsClosed}`,
    `  duration: ${summary.actualDurationSec}s (requested ${summary.requestedDurationSec}s)`,
    `  traffic: sent=${summary.messagesSent} received=${summary.messagesReceived} bytesIn=${summary.bytesIn} bytesOut=${summary.bytesOut} messagesPerSec=${summary.messagesPerSec}`,
    `  state: messages=${summary.stateMessages} perSec=${summary.stateMessagesPerSec} upserts=${summary.stateUpserts} removes=${summary.stateRemoves}`,
    `  commands: name=${summary.commandName} hz=${summary.commandHz} sent=${summary.commandsSent} ok=${summary.commandResultsOk} failed=${summary.commandResultsError}`,
    `  errors: connection=${summary.connectionErrors} protocol=${summary.protocolErrors} serverErrorMessages=${summary.errorMessages}`,
  ];
  const rejectedEntries = Object.entries(summary.rejectedReasons);
  if (rejectedEntries.length > 0) {
    lines.push(
      `  rejectedReasons: ${rejectedEntries.map(([reason, count]) => `${reason}=${count}`).join(" ")}`,
    );
  }
  const commandErrorEntries = Object.entries(summary.commandErrorsByCode);
  if (commandErrorEntries.length > 0) {
    lines.push(
      `  commandErrors: ${commandErrorEntries.map(([code, count]) => `${code}=${count}`).join(" ")}`,
    );
  }
  const errorEntries = Object.entries(summary.errorCodes);
  if (errorEntries.length > 0) {
    lines.push(
      `  serverErrors: ${errorEntries.map(([code, count]) => `${code}=${count}`).join(" ")}`,
    );
  }
  const messageEntries = Object.entries(summary.messagesByType);
  if (messageEntries.length > 0) {
    lines.push(
      `  messagesByType: ${messageEntries.map(([type, count]) => `${type}=${count}`).join(" ")}`,
    );
  }
  if (summary.errorSamples.length > 0) {
    lines.push("  samples:");
    for (const sample of summary.errorSamples) lines.push(`    - ${sample}`);
  }
  return lines.join("\n");
}

async function runLoadTest(opts: LoadOptions): Promise<void> {
  const targetUrl =
    opts.worldId !== undefined
      ? `${opts.url.replace(/\/+$/, "")}/worlds/${encodeURIComponent(opts.worldId)}`
      : opts.url;
  const suffix = randomBytes(4).toString("hex");
  const clients: ClientStats[] = [];
  const errorSamples: string[] = [];
  const addSample = (message: string): void => {
    if (errorSamples.length >= 10) return;
    const clipped = message.length > 200 ? `${message.slice(0, 200)}...` : message;
    errorSamples.push(clipped);
  };

  let finished = false;
  let stopReason: StopReason = "duration";
  const startedAt = Date.now();
  let stoppedAt = startedAt;
  let commandTimer: NodeJS.Timeout | undefined;
  let durationTimer: NodeJS.Timeout | undefined;

  const sendFrame = (client: ClientStats, raw: string): boolean => {
    if (client.ws.readyState !== WebSocket.OPEN) return false;
    try {
      client.ws.send(raw);
      client.messagesSent += 1;
      client.bytesOut += Buffer.byteLength(raw, "utf8");
      return true;
    } catch (error) {
      client.connectionErrors += 1;
      addSample(`client ${client.index}: send failed: ${describeError(error)}`);
      return false;
    }
  };

  for (let i = 0; i < opts.clients; i += 1) {
    const participantKey = `${opts.participantPrefix}-${i}-${suffix}`;
    const ws = new WebSocket(targetUrl);
    const client: ClientStats = {
      index: i,
      participantKey,
      ws,
      opened: false,
      welcomed: false,
      rejected: false,
      closed: false,
      connectStartedAt: Date.now(),
      messagesSent: 0,
      messagesReceived: 0,
      bytesIn: 0,
      bytesOut: 0,
      commandsSent: 0,
      commandSeq: 0,
      stateMessages: 0,
      stateUpserts: 0,
      stateRemoves: 0,
      commandResultsOk: 0,
      commandResultsError: 0,
      commandErrorCodes: {},
      errorMessages: 0,
      errorCodes: {},
      protocolErrors: 0,
      connectionErrors: 0,
      messagesByType: {},
    };
    clients.push(client);

    ws.on("open", () => {
      client.opened = true;
      if (finished) {
        try {
          ws.close(1000, "load test complete");
        } catch {
          // ignore close failures during shutdown
        }
        return;
      }
      const hello: Record<string, unknown> = {
        type: "hello",
        protocol: opts.protocol,
        participantKey,
      };
      if (opts.authToken !== undefined) hello.token = opts.authToken;
      sendFrame(client, JSON.stringify(hello));
    });

    ws.on("message", (data) => {
      const raw = data.toString("utf8");
      client.messagesReceived += 1;
      client.bytesIn += Buffer.byteLength(raw, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        client.protocolErrors += 1;
        addSample(`client ${client.index}: invalid JSON from server`);
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        client.protocolErrors += 1;
        addSample(`client ${client.index}: non-object message from server`);
        return;
      }
      const message = parsed as Record<string, unknown>;
      const type = message.type;
      if (typeof type !== "string") {
        client.protocolErrors += 1;
        addSample(`client ${client.index}: message without string type`);
        return;
      }
      client.messagesByType[type] = (client.messagesByType[type] ?? 0) + 1;
      switch (type) {
        case "welcome": {
          if (!client.welcomed) {
            client.welcomed = true;
            client.welcomedAt = Date.now();
          }
          break;
        }
        case "reject": {
          if (!client.rejected) {
            client.rejected = true;
            client.rejectedReason =
              typeof message.reason === "string" ? message.reason : "unknown";
          }
          break;
        }
        case "state": {
          client.stateMessages += 1;
          const upsert = message.upsert;
          if (typeof upsert === "object" && upsert !== null && !Array.isArray(upsert)) {
            client.stateUpserts += Object.keys(upsert).length;
          } else {
            client.protocolErrors += 1;
            addSample(`client ${client.index}: state without upsert object`);
          }
          if (Array.isArray(message.remove)) {
            client.stateRemoves += message.remove.length;
          } else {
            client.protocolErrors += 1;
            addSample(`client ${client.index}: state without remove array`);
          }
          break;
        }
        case "commandResult": {
          if (message.ok === true) {
            client.commandResultsOk += 1;
          } else {
            client.commandResultsError += 1;
            const code = typeof message.error === "string" ? message.error : "unknown";
            client.commandErrorCodes[code] = (client.commandErrorCodes[code] ?? 0) + 1;
          }
          break;
        }
        case "error": {
          client.errorMessages += 1;
          const code = typeof message.code === "string" ? message.code : "unknown";
          client.errorCodes[code] = (client.errorCodes[code] ?? 0) + 1;
          break;
        }
        case "pong": {
          break;
        }
        default: {
          client.protocolErrors += 1;
          addSample(`client ${client.index}: unexpected message type ${type.slice(0, 32)}`);
        }
      }
    });

    ws.on("error", (error: Error) => {
      client.connectionErrors += 1;
      addSample(`client ${client.index}: socket error: ${error.message}`);
    });

    ws.on("close", (code: number) => {
      client.closed = true;
      client.closedAt = Date.now();
      client.closeCode = code;
      if (!finished && clients.length > 0 && clients.every((item) => item.closed)) {
        void finish("all_closed");
      }
    });
  }

  const waitForClose = (client: ClientStats, timeoutMs: number): Promise<void> => {
    if (client.closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        client.ws.off("close", done);
        resolve();
      };
      client.ws.once("close", done);
      timer = setTimeout(done, timeoutMs);
    });
  };

  const buildSummary = (): LoadSummary => {
    const actualDurationMs = Math.max(0, stoppedAt - startedAt);
    const actualDurationSec = actualDurationMs / 1000;
    const rateWindow = Math.max(actualDurationSec, 0.001);
    let connected = 0;
    let welcomed = 0;
    let rejected = 0;
    let closed = 0;
    let messagesSent = 0;
    let messagesReceived = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let commandsSent = 0;
    let stateMessages = 0;
    let stateUpserts = 0;
    let stateRemoves = 0;
    let commandResultsOk = 0;
    let commandResultsError = 0;
    let errorMessages = 0;
    let connectionErrors = 0;
    let protocolErrors = 0;
    const messagesByType: Record<string, number> = {};
    const commandErrorsByCode: Record<string, number> = {};
    const errorCodes: Record<string, number> = {};
    const rejectedReasons: Record<string, number> = {};
    const mergeCounts = (target: Record<string, number>, source: Record<string, number>): void => {
      for (const [key, count] of Object.entries(source)) {
        target[key] = (target[key] ?? 0) + count;
      }
    };

    for (const client of clients) {
      if (client.opened) connected += 1;
      if (client.welcomed) welcomed += 1;
      if (client.rejected) {
        rejected += 1;
        const reason = client.rejectedReason ?? "unknown";
        rejectedReasons[reason] = (rejectedReasons[reason] ?? 0) + 1;
      }
      if (client.closed) closed += 1;
      messagesSent += client.messagesSent;
      messagesReceived += client.messagesReceived;
      bytesIn += client.bytesIn;
      bytesOut += client.bytesOut;
      commandsSent += client.commandsSent;
      stateMessages += client.stateMessages;
      stateUpserts += client.stateUpserts;
      stateRemoves += client.stateRemoves;
      commandResultsOk += client.commandResultsOk;
      commandResultsError += client.commandResultsError;
      errorMessages += client.errorMessages;
      connectionErrors += client.connectionErrors;
      protocolErrors += client.protocolErrors;
      mergeCounts(messagesByType, client.messagesByType);
      mergeCounts(commandErrorsByCode, client.commandErrorCodes);
      mergeCounts(errorCodes, client.errorCodes);
    }

    return {
      url: targetUrl,
      worldId: opts.worldId ?? null,
      protocol: opts.protocol,
      stopReason,
      clientsRequested: opts.clients,
      clientsConnected: connected,
      clientsWelcomed: welcomed,
      clientsRejected: rejected,
      clientsClosed: closed,
      rejectedReasons,
      requestedDurationSec: opts.durationSec,
      actualDurationSec: Math.round(actualDurationSec * 1000) / 1000,
      commandName: opts.commandName,
      commandHz: opts.commandHz,
      commandsSent,
      messagesSent,
      messagesReceived,
      bytesIn,
      bytesOut,
      messagesPerSec: round2(messagesReceived / rateWindow),
      stateMessages,
      stateUpserts,
      stateRemoves,
      stateMessagesPerSec: round2(stateMessages / rateWindow),
      commandResultsOk,
      commandResultsError,
      commandErrorsByCode,
      errorMessages,
      errorCodes,
      connectionErrors,
      protocolErrors,
      messagesByType,
      errorSamples: [...errorSamples],
    };
  };

  const finish = async (reason: StopReason): Promise<void> => {
    if (finished) return;
    finished = true;
    stopReason = reason;
    stoppedAt = Date.now();
    if (durationTimer !== undefined) clearTimeout(durationTimer);
    if (commandTimer !== undefined) clearInterval(commandTimer);
    process.off("SIGINT", onSigint);

    // Register close waiters before initiating close/terminate so no event is missed.
    const waits = clients.map((client) => waitForClose(client, 1500));
    for (const client of clients) {
      if (client.closed) continue;
      try {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.close(1000, "load test complete");
        } else if (client.ws.readyState === WebSocket.CONNECTING) {
          client.ws.terminate();
        } else if (client.ws.readyState === WebSocket.CLOSED) {
          client.closed = true;
        }
      } catch {
        // termination below handles leftovers
      }
    }
    await Promise.all(waits);

    const stragglers = clients.filter((client) => !client.closed);
    if (stragglers.length > 0) {
      const stragglerWaits = stragglers.map((client) => waitForClose(client, 300));
      for (const client of stragglers) {
        try {
          client.ws.terminate();
        } catch {
          // ignore termination failures
        }
      }
      await Promise.all(stragglerWaits);
    }
    for (const client of clients) {
      if (!client.closed) client.closed = true;
      try {
        client.ws.removeAllListeners();
      } catch {
        // ignore listener cleanup failures
      }
    }

    const summary = buildSummary();
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(formatSummary(summary));
    }
    process.exitCode = summary.clientsConnected > 0 && summary.clientsWelcomed > 0 ? 0 : 1;
  };

  const onSigint = (): void => {
    void finish("sigint");
  };
  process.on("SIGINT", onSigint);

  if (opts.commandHz > 0) {
    const intervalMs = Math.max(1, Math.round(1000 / opts.commandHz));
    commandTimer = setInterval(() => {
      if (finished) return;
      for (const client of clients) {
        if (!client.welcomed || client.rejected || client.closed) continue;
        if (client.ws.readyState !== WebSocket.OPEN) continue;
        client.commandSeq += 1;
        const frame = JSON.stringify({
          type: "command",
          name: opts.commandName,
          payload: opts.commandPayload,
          requestId: `req-${client.index}-${client.commandSeq}`,
        });
        if (sendFrame(client, frame)) client.commandsSent += 1;
      }
    }, intervalMs);
  }

  durationTimer = setTimeout(() => {
    void finish("duration");
  }, opts.durationSec * 1000);
}

async function main(): Promise<void> {
  let parsed: LoadOptions | "help";
  try {
    parsed = parseOptions(process.argv.slice(2), process.env);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`load-test: ${error.message}`);
      console.error("Run with --help for usage.");
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (parsed === "help") {
    console.log(USAGE);
    return;
  }
  try {
    await runLoadTest(parsed);
  } catch (error) {
    console.error(`load-test failed: ${describeError(error)}`);
    process.exitCode = 1;
  }
}

void main();
