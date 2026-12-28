import { describe, expect, it } from "vitest";
import { createLogger } from "../src/core/logger.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import {
  createTokenAuthenticator,
  type AuthRequest,
  type AuthResult,
  type Authenticator,
} from "../src/server/auth.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;

  constructor(id = "conn-1") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }

  parsed(): JsonObject[] {
    return this.sent.map((raw) => JSON.parse(raw) as JsonObject);
  }

  last(): JsonObject {
    const messages = this.parsed();
    const message = messages[messages.length - 1];
    if (message === undefined) throw new Error("expected at least one sent message");
    return message;
  }
}

function capturingLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("auth-test", {
    level: "debug",
    sink: (_level, line) => {
      lines.push(line);
    },
  });
  return { logger, lines };
}

function makeServer(authenticate?: Authenticator): WorldServer {
  return new WorldServer({
    game: { id: "auth-test-game" },
    worldId: "auth-world",
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...(authenticate !== undefined ? { authenticate } : {}),
  });
}

function hello(
  server: WorldServer,
  conn: FakeConnection,
  fields: { participantKey?: string; token?: string } = {},
): JsonObject {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, ...fields }),
  );
  return conn.last();
}

describe("createTokenAuthenticator", () => {
  const secret = "s3cr3t-token-value";

  it("accepts a matching token without overriding participantKey", () => {
    const auth = createTokenAuthenticator(secret);
    const result = auth({
      connectionId: "c1",
      token: secret,
      participantKey: "alice",
    });
    expect(result).toEqual({ ok: true });
    expect("participantKey" in result).toBe(false);
  });

  it("rejects mismatching and missing tokens as unauthorized", () => {
    const auth = createTokenAuthenticator(secret);
    expect(auth({ connectionId: "c1", token: "wrong" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(auth({ connectionId: "c1", token: secret + "x" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(auth({ connectionId: "c1" })).toEqual({ ok: false, reason: "unauthorized" });
    expect(auth({ connectionId: "c1", token: "" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
  });

  it("throws for an empty or invalid expected token", () => {
    expect(() => createTokenAuthenticator("")).toThrow(/expectedToken/);
    expect(() => createTokenAuthenticator(null as unknown as string)).toThrow(/expectedToken/);
    expect(() => createTokenAuthenticator(42 as unknown as string)).toThrow(/expectedToken/);
  });
});

describe("WorldServer authentication hook", () => {
  const secret = "super-secret-token-do-not-log";

  it("accepts a matching token and uses hello.participantKey when no override is returned", () => {
    const auth = createTokenAuthenticator(secret);
    let receivedRequest: AuthRequest | undefined;
    const server = makeServer((request) => {
      receivedRequest = request;
      return auth(request);
    });
    const conn = new FakeConnection("c1");
    const welcome = hello(server, conn, { participantKey: "alice", token: secret });
    expect(welcome).toMatchObject({
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "s1",
      participantKey: "alice",
    });
    expect(receivedRequest).toEqual({
      connectionId: "c1",
      token: secret,
      participantKey: "alice",
    });
    expect(server.listSessions()[0]?.participantKey).toBe("alice");
    expect(conn.closed).toBe(false);
  });

  it("uses the authenticator's participantKey override when provided", () => {
    const server = makeServer(() => ({ ok: true, participantKey: "canonical-alice" }));
    const conn = new FakeConnection("c1");
    const welcome = hello(server, conn, { participantKey: "alice", token: secret });
    expect(welcome).toMatchObject({
      type: "welcome",
      participantKey: "canonical-alice",
    });
    expect(server.listSessions()[0]?.participantKey).toBe("canonical-alice");
  });

  it("generates a guest key when neither hello nor the authenticator provides one", () => {
    const server = makeServer(() => ({ ok: true }));
    const conn = new FakeConnection("c1");
    const welcome = hello(server, conn, { token: secret });
    expect(welcome).toMatchObject({
      type: "welcome",
      participantKey: "guest-1",
    });
  });

  it("rejects missing or wrong tokens without creating a session or calling onJoin", () => {
    let joinCalls = 0;
    const server = new WorldServer({
      game: {
        id: "auth-test-game",
        onJoin() {
          joinCalls += 1;
        },
      },
      worldId: "auth-world",
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      authenticate: createTokenAuthenticator(secret),
    });

    const missing = new FakeConnection("missing");
    expect(hello(server, missing, { participantKey: "alice" })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(missing.closed).toBe(true);
    expect(joinCalls).toBe(0);
    expect(server.listSessions()).toEqual([]);
    expect(server.world.entityCount()).toBe(0);

    const wrong = new FakeConnection("wrong");
    expect(hello(server, wrong, { participantKey: "alice", token: "wrong" })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(wrong.closed).toBe(true);
    expect(joinCalls).toBe(0);
    expect(server.listSessions()).toEqual([]);
    expect(server.world.entityCount()).toBe(0);

    // An empty token fails schema validation before authentication runs.
    const empty = new FakeConnection("empty");
    server.attachConnection(empty);
    server.handleRawMessage(
      empty,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: "" }),
    );
    expect(empty.last()).toMatchObject({ type: "error", code: "invalid_message" });
    expect(empty.closed).toBe(true);
    expect(joinCalls).toBe(0);
    expect(server.listSessions()).toEqual([]);
  });

  it("preserves a custom rejection reason", () => {
    const server = makeServer(() => ({ ok: false, reason: "maintenance_mode" }));
    const conn = new FakeConnection("c1");
    const reply = hello(server, conn, { token: secret });
    expect(reply).toEqual({ type: "reject", reason: "maintenance_mode" });
    expect(conn.closed).toBe(true);
    expect(server.listSessions()).toEqual([]);
  });

  it("falls back to unauthorized for an empty rejection reason", () => {
    const server = makeServer(() => ({ ok: false, reason: "" }));
    const conn = new FakeConnection("c1");
    expect(hello(server, conn, { token: secret })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(conn.closed).toBe(true);
  });

  it("rejects auth_error on throwing authenticator and never logs the token", () => {
    const { logger, lines } = capturingLogger();
    const server = new WorldServer({
      game: { id: "auth-test-game" },
      worldId: "auth-world",
      logger,
      authenticate: () => {
        throw new Error("auth service down");
      },
    });
    const conn = new FakeConnection("c-throw");
    const reply = hello(server, conn, { participantKey: "alice", token: secret });
    expect(reply).toEqual({ type: "reject", reason: "auth_error" });
    expect(conn.closed).toBe(true);
    expect(server.listSessions()).toEqual([]);

    const output = lines.join("\n");
    expect(output).toContain("c-throw");
    expect(output).toContain("auth service down");
    expect(output).not.toContain(secret);
  });

  it("logs rejected authentication without the token", () => {
    const { logger, lines } = capturingLogger();
    const server = new WorldServer({
      game: { id: "auth-test-game" },
      worldId: "auth-world",
      logger,
      authenticate: createTokenAuthenticator(secret),
    });
    const conn = new FakeConnection("c-log");
    const reply = hello(server, conn, { token: "wrong-token-value" });
    expect(reply).toEqual({ type: "reject", reason: "unauthorized" });
    expect(conn.closed).toBe(true);

    const output = lines.join("\n");
    expect(output).toContain("c-log");
    expect(output).toContain("unauthorized");
    expect(output).not.toContain("wrong-token-value");
    expect(output).not.toContain(secret);
  });

  it("rejects an invalid participantKey override from the authenticator as auth_error", () => {
    const invalidOverrides: unknown[] = ["", "x".repeat(129), "bad\nkey", "bad\u0000key", 123];
    for (const [index, override] of invalidOverrides.entries()) {
      const server = makeServer(
        () => ({ ok: true, participantKey: override as string }) as AuthResult,
      );
      const conn = new FakeConnection(`bad-override-${index}`);
      const reply = hello(server, conn, { token: secret });
      expect(reply).toEqual({ type: "reject", reason: "auth_error" });
      expect(conn.closed).toBe(true);
      expect(server.listSessions()).toEqual([]);
      expect(server.world.entityCount()).toBe(0);
    }
  });

  it("ignores the token when no authenticator is configured", () => {
    const server = makeServer();
    const conn = new FakeConnection("c1");
    const welcome = hello(server, conn, { participantKey: "alice", token: secret });
    expect(welcome).toMatchObject({ type: "welcome", participantKey: "alice" });
    expect(conn.closed).toBe(false);
    expect(server.listSessions()).toHaveLength(1);
  });
});
