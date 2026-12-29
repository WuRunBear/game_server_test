import { afterEach, describe, expect, it } from "vitest";
import { demoGame } from "../games/demo/index.js";
import { AuditLog, sanitizeAuditDetails, type AuditInput } from "../src/core/audit.js";
import { createLogger, createScopedLogger, silentLogger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { AccountService } from "../src/server/accounts.js";
import { createTokenAuthenticator } from "../src/server/auth.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldServer } from "../src/server/world-server.js";

const hosts: WorldHost[] = [];
const opsServers: OpsServer[] = [];

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
  closed = false;

  constructor(id = "c1") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(): void {
    this.closed = true;
  }
}

function captureLogger(scope = "audit"): {
  logger: ReturnType<typeof createLogger>;
  lines: string[];
} {
  const lines: string[] = [];
  const logger = createLogger(scope, {
    level: "debug",
    sink: (_level, line) => {
      lines.push(line);
    },
  });
  return { logger, lines };
}

afterEach(async () => {
  for (const server of opsServers.splice(0)) {
    try {
      await server.close();
    } catch {
      // best effort
    }
  }
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // best effort
    }
  }
});

describe("AuditLog", () => {
  it("is bounded in memory while every entry is durably emitted to logger and sink", () => {
    const { logger, lines } = captureLogger("base");
    const scoped = createScopedLogger("audit", logger);
    const sinkEntries: Array<Record<string, unknown>> = [];
    let now = 1000;
    const audit = new AuditLog({
      capacity: 3,
      now: () => {
        now += 1;
        return now;
      },
      logger: scoped,
      sink: (entry) => {
        sinkEntries.push(JSON.parse(JSON.stringify(entry)) as Record<string, unknown>);
      },
    });

    expect(audit.capacity).toBe(3);
    expect(audit.size).toBe(0);
    expect(audit.total).toBe(0);
    for (let index = 1; index <= 5; index += 1) {
      audit.record({
        actor: "admin",
        action: `action.${index}`,
        outcome: "success",
        worldId: "world-1",
        target: `target-${index}`,
        details: { index },
      });
    }

    expect(audit.size).toBe(3);
    expect(audit.total).toBe(5);
    expect(audit.recent().map((entry) => entry.action)).toEqual([
      "action.5",
      "action.4",
      "action.3",
    ]);
    expect(audit.recent().map((entry) => entry.id)).toEqual([5, 4, 3]);
    expect(audit.recent().map((entry) => entry.timestamp)).toEqual([1005, 1004, 1003]);
    expect(audit.recent(2).map((entry) => entry.action)).toEqual(["action.5", "action.4"]);
    expect(audit.recent(99)).toHaveLength(3);
    expect(() => audit.recent(0)).toThrow(/limit/);

    // Entries are immutable snapshots.
    const first = audit.recent()[0]!;
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.details)).toBe(true);

    // Logger and sink received all 5 entries even though only 3 are retained.
    expect(sinkEntries).toHaveLength(5);
    expect(sinkEntries.map((entry) => entry.action)).toEqual([
      "action.1",
      "action.2",
      "action.3",
      "action.4",
      "action.5",
    ]);
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.scope).toBe("audit");
      expect(parsed.level).toBe("info");
      expect(parsed.message).toBe(parsed.action);
    }

    // Sustained logging stays bounded in memory but keeps emitting.
    for (let index = 0; index < 100; index += 1) {
      audit.record({ actor: "system", action: "burst", outcome: "success" });
    }
    expect(audit.size).toBe(3);
    expect(audit.total).toBe(105);
    expect(sinkEntries).toHaveLength(105);
    expect(lines).toHaveLength(105);
    expect(audit.recent().every((entry) => entry.action === "burst")).toBe(true);
  });

  it("validates options, inputs and outcome log levels", () => {
    const { logger, lines } = captureLogger("audit");
    expect(() => new AuditLog({ capacity: 0 })).toThrow(/capacity/);
    expect(() => new AuditLog({ capacity: 1.5 })).toThrow(/capacity/);
    expect(() => new AuditLog({ now: "bad" as unknown as () => number })).toThrow(/now/);
    expect(() => new AuditLog({ sink: "bad" as unknown as (entry: unknown) => void })).toThrow(
      /sink/,
    );
    const audit = new AuditLog({ capacity: 2, now: () => 42, logger });
    expect(() => audit.record(null as unknown as AuditInput)).toThrow(/entry/);
    expect(() => audit.record({ actor: "a", action: "", outcome: "success" })).toThrow(/action/);
    expect(() =>
      audit.record({ actor: "a", action: "x", outcome: "nope" as unknown as "success" }),
    ).toThrow(/outcome/);
    expect(() => audit.recent(-1)).toThrow(/limit/);

    audit.record({ actor: "admin", action: "ok", outcome: "success" });
    audit.record({ actor: "admin", action: "no", outcome: "failure" });
    audit.record({ actor: "admin", action: "bad", outcome: "error" });
    expect(lines.map((line) => (JSON.parse(line) as { level: string }).level)).toEqual([
      "info",
      "warn",
      "error",
    ]);
    expect(audit.size).toBe(2);
    expect(audit.recent().map((entry) => entry.action)).toEqual(["bad", "no"]);
  });

  it("redacts secrets and Authorization headers recursively without breaking structure", () => {
    const { logger, lines } = captureLogger("audit");
    const audit = new AuditLog({ logger, now: () => 7 });
    const secrets = [
      "tok-secret-1",
      "Bearer abc123",
      "pw-secret",
      "client-secret-1",
      "api-key-secret-1",
      "cookie-secret-1",
      "bearer-top-secret",
      "tok-2",
      "array-secret",
      "nested-auth-secret",
    ];
    const cyclic: Record<string, unknown> = { safe: "cycle-ok" };
    cyclic.self = cyclic;

    const entry = audit.record({
      actor: "admin",
      action: "secrets.test",
      outcome: "failure",
      target: "alice",
      details: {
        token: "tok-secret-1",
        password: "pw-secret",
        clientSecret: "client-secret-1",
        apiKey: "api-key-secret-1",
        cookie: "cookie-secret-1",
        Authorization: "Bearer abc123",
        headers: { authorization: "Bearer nested-auth-secret", "x-safe": "keep-me" },
        nested: {
          tokenHash: "hash-value",
          safe: "visible",
          message: "prefix Bearer bearer-top-secret suffix",
          list: [{ token: "tok-2" }, "Bearer array-secret", "plain"],
        },
        cyclic,
        bigintValue: 123n,
        badNumber: Number.NaN,
      },
    });

    const serialized = JSON.stringify(entry);
    for (const secret of [...secrets, "hash-value"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("visible");
    expect(serialized).toContain("cycle-ok");
    expect(serialized).toContain("[circular]");
    expect(serialized).toContain("keep-me");
    expect(entry.details).toMatchObject({
      token: "[redacted]",
      password: "[redacted]",
      clientSecret: "[redacted]",
      apiKey: "[redacted]",
      cookie: "[redacted]",
      Authorization: "[redacted]",
      headers: { authorization: "[redacted]", "x-safe": "keep-me" },
      nested: {
        tokenHash: "[redacted]",
        safe: "visible",
        message: "prefix Bearer [redacted] suffix",
        list: [{ token: "[redacted]" }, "Bearer [redacted]", "plain"],
      },
      bigintValue: "123",
      badNumber: null,
    });
    const output = lines.join("\n");
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
    expect(JSON.parse(lines[0]!).scope).toBe("audit");

    // Unknown top-level fields are never copied into the audit entry.
    const extra = audit.record({
      actor: "admin",
      action: "extra.fields",
      outcome: "success",
      token: "toplevel-token-secret",
      password: "toplevel-password-secret",
    } as unknown as AuditInput);
    expect(JSON.stringify(extra)).not.toContain("toplevel");
    expect("token" in extra).toBe(false);

    const sanitized = sanitizeAuditDetails({
      token: "s1",
      ok: true,
      nested: { password: "s2" },
    });
    expect(sanitized).toEqual({
      token: "[redacted]",
      ok: true,
      nested: { password: "[redacted]" },
    });
  });
});

describe("WorldServer authentication audit", () => {
  it("records auth/join outcomes without ever logging tokens", () => {
    const { logger, lines } = captureLogger("world-audit");
    const secret = "join-secret-token-do-not-log";
    const wrong = "wrong-join-token-do-not-log";
    const server = new WorldServer({
      game: { id: "audit-game" },
      worldId: "audit-world",
      logger,
      authenticate: createTokenAuthenticator(secret),
    });

    const bad = new FakeConnection("conn-bad");
    server.attachConnection(bad);
    server.handleRawMessage(
      bad,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: wrong, participantKey: "mallory" }),
    );
    expect(bad.closed).toBe(true);

    const good = new FakeConnection("conn-good");
    server.attachConnection(good);
    server.handleRawMessage(
      good,
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        token: secret,
        participantKey: "alice",
      }),
    );
    expect(good.closed).toBe(false);

    const entries = server.auditLog.recent();
    expect(entries.map((entry) => entry.action)).toEqual([
      "session.join",
      "auth.success",
      "auth.failure",
    ]);
    expect(entries[0]).toMatchObject({
      actor: "alice",
      action: "session.join",
      outcome: "success",
      worldId: "audit-world",
      details: { participantKey: "alice", connectionId: "conn-good" },
    });
    expect(entries[1]).toMatchObject({
      actor: "alice",
      action: "auth.success",
      outcome: "success",
      worldId: "audit-world",
      details: { connectionId: "conn-good", participantKey: "alice" },
    });
    expect(entries[2]).toMatchObject({
      actor: "anonymous",
      action: "auth.failure",
      outcome: "failure",
      worldId: "audit-world",
      details: { connectionId: "conn-bad", reason: "unauthorized" },
    });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(wrong);
    const output = lines.join("\n");
    expect(output).not.toContain(secret);
    expect(output).not.toContain(wrong);
    expect(output).toContain('"scope":"audit"');
  });

  it("records account auth failures using account names safely", async () => {
    const { logger, lines } = captureLogger("account-audit");
    const accounts = await AccountService.open();
    const alice = await accounts.createAccount("alice", ["player"]);
    const server = new WorldServer({
      game: { id: "account-audit-game" },
      worldId: "account-audit-world",
      logger,
      authenticate: (request) => {
        const account = request.token ? accounts.verifyToken(request.token) : null;
        return account
          ? { ok: true, participantKey: account.name }
          : { ok: false, reason: "unauthorized" };
      },
    });
    const conn = new FakeConnection("acc-conn");
    server.attachConnection(conn);
    server.handleRawMessage(
      conn,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: alice.token }),
    );
    expect(conn.closed).toBe(false);
    expect(server.auditLog.recent()[0]).toMatchObject({
      actor: "alice",
      action: "session.join",
      outcome: "success",
    });
    expect(JSON.stringify(server.auditLog.recent())).not.toContain(alice.token);
    expect(lines.join("\n")).not.toContain(alice.token);
  });
});

describe("OpsServer audit endpoint and ops audit trail", () => {
  it("enforces admin auth on /admin/audit and returns bounded recent entries", async () => {
    const auditSink: string[] = [];
    const auditLogger = createLogger("audit", {
      level: "debug",
      sink: (_level, line) => auditSink.push(line),
    });
    const auditLog = new AuditLog({ capacity: 50, logger: auditLogger, now: () => 1234 });
    const host = await WorldHost.create({
      server: {
        game: demoGame,
        worldId: "ops-audit-world",
        authenticate: createTokenAuthenticator("join-secret"),
      },
      store: new MemoryWorldStore(),
      audit: auditLog,
      logger: silentLogger(),
      saveOnStop: false,
    });
    hosts.push(host);

    const badHello = new FakeConnection("bad-hello");
    host.server.attachConnection(badHello);
    host.server.handleRawMessage(
      badHello,
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, token: "bad-join-token" }),
    );
    expect(host.auditLog.recent()[0]).toMatchObject({
      action: "auth.failure",
      outcome: "failure",
      details: { reason: "unauthorized" },
    });

    const accounts = await AccountService.open();
    const ops = new OpsServer({
      host,
      port: 0,
      adminToken: "admin-secret-token",
      accounts,
      logger: silentLogger(),
    });
    const address = await ops.start();
    opsServers.push(ops);
    const base = `http://127.0.0.1:${address.port}`;
    const auth = { Authorization: "Bearer admin-secret-token" };

    // Missing/wrong bearer auth is enforced like other admin routes.
    for (const headers of [{}, { Authorization: "Bearer wrong-secret-token" }] as Array<
      Record<string, string>
    >) {
      const res = await fetch(`${base}/admin/audit`, { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    const wrongMethod = await fetch(`${base}/admin/audit`, {
      method: "POST",
      headers: auth,
    });
    expect(wrongMethod.status).toBe(405);
    expect(await wrongMethod.json()).toEqual({ error: "method_not_allowed" });

    const listRes = await fetch(`${base}/admin/audit`, { headers: auth });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listText = await listRes.text();
    expect(listText).not.toContain("admin-secret-token");
    expect(listText).not.toContain("wrong-secret-token");
    expect(listText).not.toContain("join-secret");
    expect(listText).not.toContain("bad-join-token");
    const list = JSON.parse(listText) as {
      entries: Array<Record<string, any>>;
      capacity: number;
      size: number;
      total: number;
    };
    expect(list.capacity).toBe(50);
    expect(list.size).toBe(list.entries.length);
    expect(list.total).toBe(list.entries.length);
    expect(list.entries[0]).toMatchObject({
      action: "admin.auth",
      outcome: "failure",
      details: { method: "GET", path: "/admin/audit", reason: "unauthorized" },
    });
    expect(list.entries.some((entry) => entry.action === "auth.failure")).toBe(true);

    // Limit validation and slicing.
    for (const raw of ["0", "-1", "abc", "1.5"]) {
      const res = await fetch(`${base}/admin/audit?limit=${raw}`, { headers: auth });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
    const limited = (await (
      await fetch(`${base}/admin/audit?limit=1`, { headers: auth })
    ).json()) as { entries: unknown[]; capacity: number; size: number; total: number };
    expect(limited.entries).toHaveLength(1);
    expect(limited.capacity).toBe(50);
    expect(limited.total).toBeGreaterThan(limited.entries.length);

    // Admin save and kick produce success/failure audit entries.
    const saveRes = await fetch(`${base}/admin/save`, { method: "POST", headers: auth });
    expect(saveRes.status).toBe(200);
    const kickRes = await fetch(`${base}/admin/kick`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "missing" }),
    });
    expect(kickRes.status).toBe(404);

    // Account lifecycle audit entries never contain admin/account tokens.
    const createRes = await fetch(`${base}/admin/accounts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "alice", roles: ["admin", "builder"] }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { token: string };
    const createdToken = created.token;

    const rotateRes = await fetch(`${base}/admin/accounts/alice/rotate`, {
      method: "POST",
      headers: auth,
    });
    expect(rotateRes.status).toBe(200);
    const rotated = (await rotateRes.json()) as { token: string };
    const rotatedToken = rotated.token;

    const disableRes = await fetch(`${base}/admin/accounts/alice/disable`, {
      method: "POST",
      headers: auth,
    });
    expect(disableRes.status).toBe(200);
    const enableRes = await fetch(`${base}/admin/accounts/alice/enable`, {
      method: "POST",
      headers: auth,
    });
    expect(enableRes.status).toBe(200);
    const duplicateRes = await fetch(`${base}/admin/accounts`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "alice" }),
    });
    expect(duplicateRes.status).toBe(409);
    const deleteRes = await fetch(`${base}/admin/accounts/alice`, {
      method: "DELETE",
      headers: auth,
    });
    expect(deleteRes.status).toBe(200);

    const finalText = await (await fetch(`${base}/admin/audit`, { headers: auth })).text();
    for (const secret of [
      "admin-secret-token",
      createdToken,
      rotatedToken,
      "join-secret",
      "bad-join-token",
    ]) {
      expect(finalText).not.toContain(secret);
    }
    const final = JSON.parse(finalText) as { entries: Array<Record<string, any>> };
    const actions = final.entries.map((entry) => `${entry.action}:${entry.outcome}`);
    for (const expected of [
      "admin.save:success",
      "admin.kick:failure",
      "admin.account.create:success",
      "admin.account.rotate:success",
      "admin.account.disable:success",
      "admin.account.enable:success",
      "admin.account.create:failure",
      "admin.account.delete:success",
    ]) {
      expect(actions).toContain(expected);
    }
    const createEntry = final.entries.find(
      (entry) => entry.action === "admin.account.create" && entry.outcome === "success",
    )!;
    expect(createEntry).toMatchObject({
      actor: "admin",
      target: "alice",
      details: { account: "alice", roles: ["admin", "builder"] },
    });
    expect(createEntry.details).not.toHaveProperty("token");
    const sinkOutput = auditSink.join("\n");
    for (const secret of [createdToken, rotatedToken, "admin-secret-token"]) {
      expect(sinkOutput).not.toContain(secret);
    }
    expect(auditLog.size).toBeLessThanOrEqual(50);
  });

  it("returns 503 admin_disabled on /admin/audit without an admin token and audits failures", async () => {
    const auditLogger = createLogger("audit", { level: "debug", sink: () => {} });
    const auditLog = new AuditLog({ capacity: 5, logger: auditLogger, now: () => 99 });
    const host = await WorldHost.create({
      server: { game: demoGame, worldId: "no-admin" },
      audit: auditLog,
      logger: silentLogger(),
      saveOnStop: false,
    });
    hosts.push(host);
    const ops = new OpsServer({ host, port: 0, logger: silentLogger() });
    const address = await ops.start();
    opsServers.push(ops);
    const base = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${base}/admin/audit`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "admin_disabled" });
    expect(auditLog.recent()[0]).toMatchObject({
      action: "admin.auth",
      outcome: "failure",
      details: { method: "GET", path: "/admin/audit", reason: "admin_disabled" },
    });
    expect(auditLog.recent()).toHaveLength(1);
  });
});
