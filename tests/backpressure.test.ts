import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { silentLogger, type Logger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import {
  DEFAULT_MAX_BUFFERED_BYTES,
  sendWithBackpressure,
  WS_OPEN_STATE,
  type BackpressureSocket,
} from "../src/server/backpressure.js";
import { WorldGateway } from "../src/server/world-gateway.js";
import { WorldManager } from "../src/server/world-manager.js";
import { WorldServer } from "../src/server/world-server.js";
import { WsGateway } from "../src/server/ws-gateway.js";

interface LogEntry {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}

function recordingLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      entries.push({ level, message, ...(fields !== undefined ? { fields } : {}) });
    };
  return {
    logger: {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
    entries,
  };
}

class FakeSocket implements BackpressureSocket {
  readyState: number;
  bufferedAmount: number;
  readonly sent: string[] = [];
  terminateCalls = 0;
  sendError: unknown = null;
  terminateError: unknown = null;

  constructor(options: { readyState?: number; bufferedAmount?: number } = {}) {
    this.readyState = options.readyState ?? WS_OPEN_STATE;
    this.bufferedAmount = options.bufferedAmount ?? 0;
  }

  send(data: string): void {
    if (this.sendError !== null) throw this.sendError;
    this.sent.push(data);
  }

  terminate(): void {
    this.terminateCalls += 1;
    if (this.terminateError !== null) throw this.terminateError;
  }
}

describe("sendWithBackpressure helper", () => {
  it("sends when open and bufferedAmount <= limit (including exactly equal)", () => {
    const { logger, entries } = recordingLogger();

    const below = new FakeSocket({ bufferedAmount: 99 });
    expect(
      sendWithBackpressure(below, "frame-below", {
        maxBufferedBytes: 100,
        logger,
        connectionId: "c1",
      }),
    ).toBe("sent");
    expect(below.sent).toEqual(["frame-below"]);
    expect(below.terminateCalls).toBe(0);

    const equal = new FakeSocket({ bufferedAmount: 100 });
    expect(
      sendWithBackpressure(equal, "frame-equal", {
        maxBufferedBytes: 100,
        logger,
        connectionId: "c2",
      }),
    ).toBe("sent");
    expect(equal.sent).toEqual(["frame-equal"]);
    expect(equal.terminateCalls).toBe(0);

    expect(entries).toEqual([]);
  });

  it("drops, logs and terminates when bufferedAmount exceeds the limit", () => {
    const { logger, entries } = recordingLogger();
    const raw = '{"type":"state","secret":"tok-secret-123"}';
    const ws = new FakeSocket({ bufferedAmount: 101 });

    const outcome = sendWithBackpressure(ws, raw, {
      maxBufferedBytes: 100,
      logger,
      connectionId: "c7",
    });

    expect(outcome).toBe("dropped_backpressure");
    expect(ws.sent).toEqual([]);
    expect(ws.terminateCalls).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("warn");
    expect(entries[0]?.message).toMatch(/buffer/i);
    expect(entries[0]?.fields?.connectionId).toBe("c7");
    expect(entries[0]?.fields?.bufferedAmount).toBe(101);
    expect(entries[0]?.fields?.maxBufferedBytes).toBe(100);
    expect(JSON.stringify(entries)).not.toContain("tok-secret-123");
  });

  it("treats maxBufferedBytes 0 as disabled even with a huge buffer", () => {
    const { logger, entries } = recordingLogger();
    const ws = new FakeSocket({ bufferedAmount: 10_000_000 });

    expect(
      sendWithBackpressure(ws, "unlimited-frame", {
        maxBufferedBytes: 0,
        logger,
        connectionId: "c0",
      }),
    ).toBe("sent");
    expect(ws.sent).toEqual(["unlimited-frame"]);
    expect(ws.terminateCalls).toBe(0);
    expect(entries).toEqual([]);
  });

  it("skips non-open sockets without sending or terminating", () => {
    for (const state of [0, 2, 3]) {
      const { logger, entries } = recordingLogger();
      const ws = new FakeSocket({ readyState: state, bufferedAmount: 999_999 });

      expect(
        sendWithBackpressure(ws, "frame", {
          maxBufferedBytes: 10,
          logger,
          connectionId: "c",
        }),
        `readyState ${state}`,
      ).toBe("skipped_not_open");
      expect(ws.sent, `readyState ${state}`).toEqual([]);
      expect(ws.terminateCalls, `readyState ${state}`).toBe(0);
      expect(entries, `readyState ${state}`).toEqual([]);
    }
  });

  it("returns send_error, logs and terminates when send throws", () => {
    const { logger, entries } = recordingLogger();
    const ws = new FakeSocket();
    ws.sendError = new Error("socket closed during send");

    const outcome = sendWithBackpressure(ws, '{"type":"state","secret":"do-not-log"}', {
      maxBufferedBytes: 100,
      logger,
      connectionId: "c9",
    });

    expect(outcome).toBe("send_error");
    expect(ws.sent).toEqual([]);
    expect(ws.terminateCalls).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe("error");
    expect(entries[0]?.message).toMatch(/send/i);
    expect(entries[0]?.fields?.connectionId).toBe("c9");
    expect(entries[0]?.fields?.error).toContain("socket closed during send");
    expect(JSON.stringify(entries)).not.toContain("do-not-log");
  });

  it("never throws when terminate or the logger throws", () => {
    const throwingLogger: Logger = {
      debug: () => {
        throw new Error("debug failed");
      },
      info: () => {
        throw new Error("info failed");
      },
      warn: () => {
        throw new Error("warn failed");
      },
      error: () => {
        throw new Error("error failed");
      },
    };

    const dropped = new FakeSocket({ bufferedAmount: 200 });
    dropped.terminateError = new Error("terminate failed");
    expect(
      sendWithBackpressure(dropped, "frame", {
        maxBufferedBytes: 100,
        logger: throwingLogger,
        connectionId: "c1",
      }),
    ).toBe("dropped_backpressure");
    expect(dropped.terminateCalls).toBe(1);

    const failed = new FakeSocket();
    failed.sendError = new Error("send failed");
    failed.terminateError = new Error("terminate failed");
    expect(
      sendWithBackpressure(failed, "frame", {
        maxBufferedBytes: 100,
        logger: throwingLogger,
        connectionId: "c2",
      }),
    ).toBe("send_error");
    expect(failed.terminateCalls).toBe(1);

    // Logger is optional.
    const noLogger = new FakeSocket({ bufferedAmount: 200 });
    expect(sendWithBackpressure(noLogger, "frame", { maxBufferedBytes: 100 })).toBe(
      "dropped_backpressure",
    );
    expect(noLogger.terminateCalls).toBe(1);
  });

  it("rejects invalid maxBufferedBytes", () => {
    for (const bad of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "100" as unknown as number,
    ]) {
      const ws = new FakeSocket();
      expect(() => sendWithBackpressure(ws, "frame", { maxBufferedBytes: bad })).toThrow(
        /maxBufferedBytes/,
      );
      expect(ws.sent).toEqual([]);
      expect(ws.terminateCalls).toBe(0);
    }
  });
});

describe("gateway maxBufferedBytes option", () => {
  const managers: WorldManager[] = [];
  const gateways: Array<WsGateway | WorldGateway> = [];

  afterEach(async () => {
    for (const gateway of gateways.splice(0)) {
      try {
        await gateway.close();
      } catch {
        // best effort
      }
    }
    for (const manager of managers.splice(0)) {
      try {
        await manager.stop();
      } catch {
        // best effort
      }
    }
  });

  it("validates WsGateway maxBufferedBytes and accepts defaults/0", async () => {
    const server = new WorldServer({
      game: demoGame,
      worldId: "backpressure-ws",
      logger: silentLogger(),
    });
    const base = { server, port: 0, host: "127.0.0.1", logger: silentLogger() };

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
      expect(() => new WsGateway({ ...base, maxBufferedBytes: bad })).toThrow(/maxBufferedBytes/);
    }

    const defaulted = new WsGateway(base);
    gateways.push(defaulted);
    expect(defaulted.clientCount).toBe(0);

    const disabled = new WsGateway({ ...base, maxBufferedBytes: 0 });
    gateways.push(disabled);

    const custom = new WsGateway({
      ...base,
      maxBufferedBytes: DEFAULT_MAX_BUFFERED_BYTES * 2,
    });
    gateways.push(custom);
  });

  it("validates WorldGateway maxBufferedBytes and accepts defaults/0", async () => {
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "bp",
          server: { game: demoGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const base = {
      worlds: manager,
      port: 0,
      host: "127.0.0.1",
      heartbeatIntervalMs: 0,
      logger: silentLogger(),
    };

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
      expect(() => new WorldGateway({ ...base, maxBufferedBytes: bad })).toThrow(
        /maxBufferedBytes/,
      );
    }

    const defaulted = new WorldGateway(base);
    gateways.push(defaulted);
    expect(defaulted.clientCount).toBe(0);

    const disabled = new WorldGateway({ ...base, maxBufferedBytes: 0 });
    gateways.push(disabled);
  });
});
