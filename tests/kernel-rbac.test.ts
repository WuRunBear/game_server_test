import { afterEach, describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { createLogger, silentLogger } from "../src/core/logger.js";
import type { GameContext, GameDefinition } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { AccountService, createAccountAuthenticator } from "../src/server/accounts.js";
import { createTokenAuthenticator, type Authenticator } from "../src/server/auth.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldServer } from "../src/server/world-server.js";

type JsonObject = Record<string, any>;

const Score = defineComponent<number>("RbacScore", { replicated: true });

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

  clear(): void {
    this.sent.length = 0;
  }
}

function capturingLogger(scope = "rbac-test"): {
  logger: ReturnType<typeof createLogger>;
  lines: string[];
} {
  const lines: string[] = [];
  const logger = createLogger(scope, {
    level: "debug",
    sink: (_level, line) => lines.push(line),
  });
  return { logger, lines };
}

function makeGame(): { game: GameDefinition; commandCalls: () => number } {
  let commandCalls = 0;
  const game: GameDefinition = {
    id: "rbac-test-game",
    components: [Score],
    onJoin(ctx: GameContext, session) {
      if (session.entityId !== null) return;
      const eid = ctx.world.createEntity("avatar", { components: [[Score, 0]] });
      ctx.bindEntity(session.sessionId, eid);
      ctx.emitTo(session.sessionId, "joined", { participantKey: session.participantKey });
    },
    commands: {
      bump(ctx: GameContext, session, payload: unknown) {
        commandCalls += 1;
        const amount = typeof payload === "number" ? payload : 1;
        if (session.entityId !== null) {
          const current = ctx.world.getComponent(session.entityId, Score) ?? 0;
          ctx.world.setComponent(session.entityId, Score, current + amount);
        }
        ctx.emitAll("bumped", { by: session.participantKey, amount });
      },
    },
  };
  return { game, commandCalls: () => commandCalls };
}

function makeServer(
  game: GameDefinition,
  options: { authenticate?: Authenticator; maxCommandsPerTick?: number; logger?: ReturnType<typeof createLogger> } = {},
): WorldServer {
  return new WorldServer({
    game,
    worldId: "rbac-world",
    logger: options.logger ?? silentLogger(),
    ...(options.authenticate !== undefined ? { authenticate: options.authenticate } : {}),
    ...(options.maxCommandsPerTick !== undefined
      ? { maxCommandsPerTick: options.maxCommandsPerTick }
      : {}),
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

function send(server: WorldServer, conn: FakeConnection, message: JsonObject): void {
  server.handleRawMessage(conn, JSON.stringify(message));
}

function sendCommand(
  server: WorldServer,
  conn: FakeConnection,
  name: string,
  requestId?: string,
  payload?: unknown,
): void {
  send(server, conn, {
    type: "command",
    name,
    ...(payload !== undefined ? { payload } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  });
}

function commandResults(conn: FakeConnection): JsonObject[] {
  return conn.parsed().filter((message) => message.type === "commandResult");
}

function stateEvents(conn: FakeConnection): JsonObject[] {
  return conn
    .parsed()
    .filter((message) => message.type === "state")
    .flatMap((message) => (message.events as JsonObject[] | undefined) ?? []);
}

const hosts: WorldHost[] = [];
const opsServers: OpsServer[] = [];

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

describe("RBAC role model and authentication", () => {
  it("createAccountAuthenticator returns verified account roles and blocks disabled accounts", async () => {
    const service = await AccountService.open();
    const auth = createAccountAuthenticator(service);
    const player = await service.createAccount("player-one");
    const observer = await service.createAccount("observer-one", ["observer"]);
    const multi = await service.createAccount("multi-role", ["observer", "player", "builder"]);
    const admin = await service.createAccount("admin-one", ["admin", "builder"]);

    expect(auth({ connectionId: "c1", token: player.token })).toEqual({
      ok: true,
      participantKey: "player-one",
      roles: ["player"],
    });
    expect(auth({ connectionId: "c1", token: observer.token })).toEqual({
      ok: true,
      participantKey: "observer-one",
      roles: ["observer"],
    });
    expect(auth({ connectionId: "c1", token: multi.token })).toEqual({
      ok: true,
      participantKey: "multi-role",
      roles: ["observer", "player", "builder"],
    });
    expect(auth({ connectionId: "c1", token: admin.token })).toEqual({
      ok: true,
      participantKey: "admin-one",
      roles: ["admin", "builder"],
    });

    await service.setDisabled("observer-one", true);
    expect(auth({ connectionId: "c1", token: observer.token })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
  });

  it("AUTH_TOKEN and open-guest joins default to the player role and can run commands", () => {
    const tokenGame = makeGame();
    const tokenServer = makeServer(tokenGame.game, {
      authenticate: createTokenAuthenticator("join-secret"),
    });
    const tokenConn = new FakeConnection("token-conn");
    expect(hello(tokenServer, tokenConn, { token: "join-secret", participantKey: "alice" })).toMatchObject({
      type: "welcome",
      participantKey: "alice",
    });
    tokenConn.clear();
    sendCommand(tokenServer, tokenConn, "bump", "r-token", 2);
    tokenServer.step();
    expect(commandResults(tokenConn)).toEqual([
      {
        type: "commandResult",
        requestId: "r-token",
        name: "bump",
        ok: true,
        tick: 1,
      },
    ]);
    expect(tokenGame.commandCalls()).toBe(1);

    const guestGame = makeGame();
    const guestServer = makeServer(guestGame.game);
    const guestConn = new FakeConnection("guest-conn");
    expect(hello(guestServer, guestConn, { participantKey: "guest-player" })).toMatchObject({
      type: "welcome",
      participantKey: "guest-player",
    });
    guestConn.clear();
    sendCommand(guestServer, guestConn, "bump", "r-guest", 3);
    guestServer.step();
    expect(commandResults(guestConn)).toEqual([
      {
        type: "commandResult",
        requestId: "r-guest",
        name: "bump",
        ok: true,
        tick: 1,
      },
    ]);
    expect(guestGame.commandCalls()).toBe(1);
  });

  it("validates authenticator roles, rejects malformed roles as auth_error and sanitizes duplicates", () => {
    const invalidRoleValues: unknown[] = [
      [],
      "player",
      ["bad role"],
      ["x".repeat(33)],
      [42],
      Array.from({ length: 65 }, (_, index) => `role-${index}`),
    ];
    for (const [index, roles] of invalidRoleValues.entries()) {
      const game = makeGame();
      const server = makeServer(game.game, {
        authenticate: () => ({ ok: true, participantKey: "alice", roles: roles as string[] }),
      });
      const conn = new FakeConnection(`invalid-${index}`);
      expect(hello(server, conn, { token: "anything" })).toEqual({
        type: "reject",
        reason: "auth_error",
      });
      expect(conn.closed).toBe(true);
      expect(server.listSessions()).toEqual([]);
      expect(server.world.entityCount()).toBe(0);
      expect(server.auditLog.recent()[0]).toMatchObject({
        action: "auth.error",
        outcome: "error",
        details: { connectionId: `invalid-${index}`, reason: "invalid_roles" },
      });
    }

    const sanitizedGame = makeGame();
    const sanitizedServer = makeServer(sanitizedGame.game, {
      authenticate: () => ({
        ok: true,
        participantKey: "multi",
        roles: ["observer", "player", "observer"],
      }),
    });
    const conn = new FakeConnection("sanitized");
    expect(hello(sanitizedServer, conn, { token: "anything" })).toMatchObject({
      type: "welcome",
      participantKey: "multi",
    });
    expect(
      sanitizedServer.auditLog.recent().find((entry) => entry.action === "auth.success"),
    ).toMatchObject({
      actor: "multi",
      details: { participantKey: "multi", roles: ["observer", "player"] },
    });
    conn.clear();
    sendCommand(sanitizedServer, conn, "bump", "r-multi");
    sanitizedServer.step();
    expect(commandResults(conn).map((result) => result.ok)).toEqual([true]);
  });
});

describe("WorldServer command RBAC", () => {
  it("observer is read-only: join/state/events work, commands are forbidden with no mutation or handler events", async () => {
    const service = await AccountService.open();
    const watcher = await service.createAccount("watcher", ["observer"]);
    const { game, commandCalls } = makeGame();
    const { logger, lines } = capturingLogger("rbac-observer");
    const server = makeServer(game, {
      authenticate: createAccountAuthenticator(service),
      logger,
    });

    const conn = new FakeConnection("observer-conn");
    expect(hello(server, conn, { token: watcher.token, participantKey: "mallory" })).toMatchObject({
      type: "welcome",
      participantKey: "watcher",
      entityId: 1,
    });
    server.step();
    const firstState = conn.parsed().find((message) => message.type === "state");
    expect(firstState).toMatchObject({
      type: "state",
      full: true,
      upsert: {
        "1": {
          id: 1,
          kind: "avatar",
          components: { RbacScore: 0 },
        },
      },
    });
    expect(firstState?.events).toEqual([
      { name: "joined", payload: { participantKey: "watcher" } },
    ]);

    conn.clear();
    sendCommand(server, conn, "bump", "obs-1", 5);
    expect(conn.last()).toEqual({
      type: "commandResult",
      requestId: "obs-1",
      name: "bump",
      ok: false,
      error: "forbidden",
      tick: 1,
    });
    server.step();
    expect(commandCalls()).toBe(0);
    expect(server.world.getComponent(1, Score)).toBe(0);
    expect(server.world.entityCount()).toBe(1);
    expect(stateEvents(conn).some((event) => event.name === "bumped")).toBe(false);

    conn.clear();
    sendCommand(server, conn, "bump");
    expect(conn.last()).toEqual({
      type: "error",
      code: "forbidden",
      message: 'Role lacks permission to run command "bump"',
    });
    expect(conn.closed).toBe(false);
    server.step();
    expect(commandCalls()).toBe(0);
    expect(server.world.getComponent(1, Score)).toBe(0);

    const forbiddenEntries = server.auditLog
      .recent()
      .filter((entry) => entry.action === "connection.forbidden");
    expect(forbiddenEntries).toHaveLength(2);
    expect(forbiddenEntries[0]).toMatchObject({
      actor: "watcher",
      action: "connection.forbidden",
      outcome: "failure",
      target: "s1",
      worldId: "rbac-world",
      details: {
        connectionId: "observer-conn",
        sessionId: "s1",
        participantKey: "watcher",
        command: "bump",
        roles: ["observer"],
        reason: "forbidden",
      },
    });
    const auditText = JSON.stringify(server.auditLog.recent());
    expect(auditText).not.toContain(watcher.token);
    expect(lines.join("\n")).not.toContain(watcher.token);

    // Reconnect keeps the account's observer roles (and owned entity).
    server.detachConnection(conn);
    const reconnected = new FakeConnection("observer-reconnect");
    expect(hello(server, reconnected, { token: watcher.token })).toMatchObject({
      type: "welcome",
      participantKey: "watcher",
      entityId: 1,
    });
    server.step();
    reconnected.clear();
    sendCommand(server, reconnected, "bump", "obs-reconnect", 1);
    expect(commandResults(reconnected)).toEqual([
      {
        type: "commandResult",
        requestId: "obs-reconnect",
        name: "bump",
        ok: false,
        error: "forbidden",
        tick: 4,
      },
    ]);
    server.step();
    expect(commandCalls()).toBe(0);
    expect(server.world.getComponent(1, Score)).toBe(0);
  });

  it("allows player/admin and combined roles, denies unknown-only roles, and delivers world events to observers", async () => {
    const service = await AccountService.open();
    const accounts = {
      player: await service.createAccount("player-role", ["player"]),
      admin: await service.createAccount("admin-role", ["admin"]),
      both: await service.createAccount("both-role", ["observer", "player"]),
      adminObserver: await service.createAccount("admin-observer", ["observer", "admin"]),
      custom: await service.createAccount("custom-role", ["builder"]),
      customObserver: await service.createAccount("custom-observer", ["builder", "observer"]),
      observer: await service.createAccount("observer-role", ["observer"]),
    };
    const { game, commandCalls } = makeGame();
    const server = makeServer(game, {
      authenticate: createAccountAuthenticator(service),
    });

    const connections = new Map<string, FakeConnection>();
    for (const [label, created] of Object.entries(accounts)) {
      const conn = new FakeConnection(`conn-${label}`);
      connections.set(label, conn);
      expect(hello(server, conn, { token: created.token })).toMatchObject({
        type: "welcome",
        participantKey: created.account.name,
      });
    }

    const allowedLabels = ["player", "admin", "both", "adminObserver"] as const;
    const deniedLabels = ["custom", "customObserver", "observer"] as const;
    for (const label of [...allowedLabels, ...deniedLabels]) {
      sendCommand(server, connections.get(label)!, "bump", `req-${label}`, 1);
    }

    // Denied commands are rejected immediately at receipt time (tick 0).
    for (const label of deniedLabels) {
      expect(commandResults(connections.get(label)!)).toEqual([
        {
          type: "commandResult",
          requestId: `req-${label}`,
          name: "bump",
          ok: false,
          error: "forbidden",
          tick: 0,
        },
      ]);
      expect(connections.get(label)!.closed).toBe(false);
    }

    server.step();
    expect(commandCalls()).toBe(allowedLabels.length);

    for (const label of allowedLabels) {
      const conn = connections.get(label)!;
      expect(commandResults(conn)).toContainEqual({
        type: "commandResult",
        requestId: `req-${label}`,
        name: "bump",
        ok: true,
        tick: 1,
      });
      const entityId = server.world.findByOwnerKey(accounts[label].account.name);
      expect(entityId).toBeDefined();
      expect(server.world.getComponent(entityId!, Score)).toBe(1);
    }
    for (const label of deniedLabels) {
      const conn = connections.get(label)!;
      expect(commandResults(conn)).toHaveLength(1);
      expect(commandResults(conn)[0]?.error).toBe("forbidden");
      const entityId = server.world.findByOwnerKey(accounts[label].account.name);
      expect(entityId).toBeDefined();
      expect(server.world.getComponent(entityId!, Score)).toBe(0);
    }

    // Observers still receive state updates/events caused by other participants.
    const observerConn = connections.get("observer")!;
    expect(stateEvents(observerConn).filter((event) => event.name === "bumped")).toHaveLength(
      allowedLabels.length,
    );
  });

  it("authorizes after rate limiting (forbidden commands consume the per-tick budget)", async () => {
    const service = await AccountService.open();
    const watcher = await service.createAccount("watcher", ["observer"]);
    const { game, commandCalls } = makeGame();
    const server = makeServer(game, {
      authenticate: createAccountAuthenticator(service),
      maxCommandsPerTick: 1,
    });
    const conn = new FakeConnection("rate-limit-conn");
    expect(hello(server, conn, { token: watcher.token })).toMatchObject({ type: "welcome" });
    conn.clear();

    sendCommand(server, conn, "bump", "r1");
    sendCommand(server, conn, "bump", "r2");
    expect(commandResults(conn)).toEqual([
      {
        type: "commandResult",
        requestId: "r1",
        name: "bump",
        ok: false,
        error: "forbidden",
        tick: 0,
      },
      {
        type: "commandResult",
        requestId: "r2",
        name: "bump",
        ok: false,
        error: "rate_limited",
        tick: 0,
      },
    ]);
    server.step();
    expect(commandCalls()).toBe(0);
    expect(
      server.auditLog.recent().filter((entry) => entry.action === "connection.forbidden"),
    ).toHaveLength(1);
  });
});

describe("OpsServer admin RBAC", () => {
  it("accepts ADMIN_TOKEN or admin-role account tokens; rejects player/observer/custom/disabled accounts", async () => {
    const accounts = await AccountService.open();
    const admin = await accounts.createAccount("ops-admin", ["admin"]);
    const adminMulti = await accounts.createAccount("ops-admin-builder", ["builder", "admin"]);
    const player = await accounts.createAccount("ops-player", ["player"]);
    const observer = await accounts.createAccount("ops-observer", ["observer"]);
    const custom = await accounts.createAccount("ops-custom", ["builder"]);
    const disabledAdmin = await accounts.createAccount("ops-disabled-admin", ["admin"]);
    await accounts.setDisabled("ops-disabled-admin", true);

    const hostCapture = capturingLogger("rbac-host");
    const opsCapture = capturingLogger("rbac-ops");
    const host = await WorldHost.create({
      server: {
        game: makeGame().game,
        worldId: "rbac-ops-world",
        authenticate: createAccountAuthenticator(accounts),
        logger: hostCapture.logger,
      },
      store: new MemoryWorldStore(),
      saveOnStop: false,
      logger: hostCapture.logger,
    });
    hosts.push(host);

    // Exercise account auth on the world server too (for log/audit leak checks).
    const worldConn = new FakeConnection("world-observer");
    expect(hello(host.server, worldConn, { token: observer.token })).toMatchObject({
      type: "welcome",
      participantKey: "ops-observer",
    });
    host.server.step();

    const adminToken = "ops-admin-secret-token";
    const ops = new OpsServer({
      host,
      port: 0,
      adminToken,
      accounts,
      logger: opsCapture.logger,
    });
    const address = await ops.start();
    opsServers.push(ops);
    const base = `http://127.0.0.1:${address.port}`;
    const bearer = (token: string): Record<string, string> => ({
      Authorization: `Bearer ${token}`,
    });

    // ADMIN_TOKEN still works.
    const adminTokenStatus = await fetch(`${base}/status`, { headers: bearer(adminToken) });
    expect(adminTokenStatus.status).toBe(200);

    // Admin-role account tokens (single or multiple roles) authorize all admin routes.
    for (const token of [admin.token, adminMulti.token]) {
      const statusRes = await fetch(`${base}/status`, { headers: bearer(token) });
      expect(statusRes.status).toBe(200);
      const worldStatusRes = await fetch(`${base}/worlds/rbac-ops-world/status`, {
        headers: bearer(token),
      });
      expect(worldStatusRes.status).toBe(200);
      const saveRes = await fetch(`${base}/admin/save`, {
        method: "POST",
        headers: bearer(token),
      });
      expect(saveRes.status).toBe(200);
      const auditRes = await fetch(`${base}/admin/audit`, { headers: bearer(token) });
      expect(auditRes.status).toBe(200);
    }

    // Valid account tokens without admin role are forbidden.
    for (const token of [player.token, observer.token, custom.token]) {
      const statusRes = await fetch(`${base}/status`, { headers: bearer(token) });
      expect(statusRes.status).toBe(403);
      expect(await statusRes.json()).toEqual({ error: "forbidden" });
      const auditRes = await fetch(`${base}/admin/audit`, { headers: bearer(token) });
      expect(auditRes.status).toBe(403);
    }

    // Missing/unknown/disabled/malformed credentials are unauthorized.
    for (const headers of [
      {},
      { Authorization: "Bearer wrong-token" },
      { Authorization: "Basic ops-admin-secret-token" },
      { Authorization: "Bearer " },
      bearer(disabledAdmin.token),
    ] as Array<Record<string, string>>) {
      const res = await fetch(`${base}/worlds/rbac-ops-world/status`, { headers });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }

    const auditText = await (await fetch(`${base}/admin/audit`, { headers: bearer(adminToken) })).text();
    for (const secret of [
      adminToken,
      admin.token,
      adminMulti.token,
      player.token,
      observer.token,
      custom.token,
      disabledAdmin.token,
      "wrong-token",
    ]) {
      expect(auditText).not.toContain(secret);
    }
    const auditJson = JSON.parse(auditText) as { entries: Array<Record<string, any>> };
    expect(auditJson.entries).toContainEqual(
      expect.objectContaining({
        action: "admin.auth",
        outcome: "failure",
        details: expect.objectContaining({ path: "/status", reason: "forbidden" }),
      }),
    );
    expect(auditJson.entries).toContainEqual(
      expect.objectContaining({
        action: "admin.auth",
        outcome: "failure",
        details: expect.objectContaining({
          path: "/worlds/rbac-ops-world/status",
          reason: "unauthorized",
        }),
      }),
    );
    const hostLogs = hostCapture.lines.join("\n");
    const opsLogs = opsCapture.lines.join("\n");
    for (const secret of [
      adminToken,
      admin.token,
      adminMulti.token,
      player.token,
      observer.token,
      custom.token,
      disabledAdmin.token,
      "wrong-token",
    ]) {
      expect(hostLogs).not.toContain(secret);
      expect(opsLogs).not.toContain(secret);
    }

    // ADMIN_TOKEN absent keeps admin routes disabled even when accounts exist.
    const disabledOps = new OpsServer({
      host,
      port: 0,
      accounts,
      logger: silentLogger(),
    });
    const disabledAddress = await disabledOps.start();
    opsServers.push(disabledOps);
    const disabledRes = await fetch(
      `http://127.0.0.1:${disabledAddress.port}/status`,
      { headers: bearer(admin.token) },
    );
    expect(disabledRes.status).toBe(503);
    expect(await disabledRes.json()).toEqual({ error: "admin_disabled" });
  });
});
