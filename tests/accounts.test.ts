import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/core/logger.js";
import type { GameDefinition } from "../src/game/definition.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import {
  AccountExistsError,
  AccountNotFoundError,
  AccountService,
  AccountValidationError,
  createAccountAuthenticator,
} from "../src/server/accounts.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";

type JsonObject = Record<string, any>;

const tempDirs: string[] = [];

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
  const logger = createLogger("accounts-test", {
    level: "debug",
    sink: (_level, line) => {
      lines.push(line);
    },
  });
  return { logger, lines };
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-accounts-"));
  tempDirs.push(dir);
  return dir;
}

const accountGame: GameDefinition = {
  id: "accounts-test-game",
  onJoin(ctx, session) {
    if (session.entityId !== null) return;
    const eid = ctx.world.createEntity("player");
    ctx.bindEntity(session.sessionId, eid);
  },
};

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

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AccountService validation and tokens", () => {
  it("validates account names", async () => {
    const service = await AccountService.open();
    const invalidNames: unknown[] = [
      "",
      " alice",
      "alice ",
      "alice bob",
      "-alice",
      ".alice",
      "_alice",
      "a/b",
      "a".repeat(65),
      "é",
      42,
      null,
      undefined,
    ];
    for (const name of invalidNames) {
      await expect(service.createAccount(name as string)).rejects.toBeInstanceOf(
        AccountValidationError,
      );
    }
    expect(service.listAccounts()).toEqual([]);

    const valid = await service.createAccount("A.b-c_1");
    expect(valid.account).toEqual({
      name: "A.b-c_1",
      roles: ["player"],
      disabled: false,
      createdAt: valid.account.createdAt,
    });
    expect(Number.isFinite(valid.account.createdAt)).toBe(true);

    const maxLength = "a".repeat(64);
    const long = await service.createAccount(maxLength);
    expect(long.account.name).toBe(maxLength);
  });

  it("validates and dedupes roles, and rejects duplicate accounts", async () => {
    const service = await AccountService.open();
    const custom = await service.createAccount("custom-roles", [
      "admin",
      "builder",
      "admin",
      "admin_1",
      "x-y",
    ]);
    expect(custom.account.roles).toEqual(["admin", "builder", "admin_1", "x-y"]);

    const invalidRoles: unknown[] = [
      "admin",
      [""],
      ["has space"],
      ["bad!"],
      ["x".repeat(33)],
      [1],
      [null],
      [],
    ];
    for (const roles of invalidRoles) {
      await expect(
        service.createAccount("bad-role", roles as string[]),
      ).rejects.toBeInstanceOf(AccountValidationError);
    }
    expect(service.getAccount("bad-role")).toBeNull();

    await expect(service.createAccount("custom-roles")).rejects.toBeInstanceOf(
      AccountExistsError,
    );
    await expect(service.createAccount("custom-roles")).rejects.toThrow(/already exists/);
  });

  it("creates opaque tokens that verify to the public account without exposing hashes", async () => {
    const service = await AccountService.open();
    const created = await service.createAccount("alice", ["player", "ops"]);
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.token.length).toBeGreaterThanOrEqual(43);
    expect(created.account).toEqual({
      name: "alice",
      roles: ["player", "ops"],
      disabled: false,
      createdAt: created.account.createdAt,
    });
    expect("tokenHash" in created.account).toBe(false);
    expect("token" in created.account).toBe(false);

    expect(service.verifyToken(created.token)).toEqual(created.account);
    expect(service.getAccount("alice")).toEqual(created.account);
    expect(JSON.stringify(service.getAccount("alice"))).not.toContain(created.token);
    const listed = JSON.stringify(service.listAccounts());
    expect(listed).not.toContain(created.token);
    expect(listed).not.toContain("tokenHash");

    for (const bad of ["", "unknown-token", null, undefined, 123, {}]) {
      expect(service.verifyToken(bad as string)).toBeNull();
    }
    expect(service.getAccount("missing")).toBeNull();

    const bob = await service.createAccount("bob");
    expect(bob.token).not.toBe(created.token);
    expect(service.listAccounts().map((account) => account.name)).toEqual(["alice", "bob"]);
  });

  it("rotates tokens and invalidates the old token immediately", async () => {
    const service = await AccountService.open();
    const original = await service.createAccount("alice", ["admin"]);
    const rotated = await service.rotateToken("alice");
    expect(rotated.token).not.toBe(original.token);
    expect(rotated.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rotated.account).toEqual(original.account);
    expect(service.verifyToken(original.token)).toBeNull();
    expect(service.verifyToken(rotated.token)).toEqual(rotated.account);
    expect(service.listAccounts()).toEqual([rotated.account]);

    await expect(service.rotateToken("missing")).rejects.toBeInstanceOf(AccountNotFoundError);
  });

  it("disables and re-enables accounts while retaining the token hash", async () => {
    const service = await AccountService.open();
    const created = await service.createAccount("alice");
    const disabled = await service.setDisabled("alice", true);
    expect(disabled).toEqual({ ...created.account, disabled: true });
    expect(service.verifyToken(created.token)).toBeNull();
    expect(service.getAccount("alice")?.disabled).toBe(true);

    const enabled = await service.setDisabled("alice", false);
    expect(enabled.disabled).toBe(false);
    expect(service.verifyToken(created.token)).toEqual(created.account);

    await expect(service.setDisabled("missing", true)).rejects.toBeInstanceOf(
      AccountNotFoundError,
    );
    await expect(
      service.setDisabled("alice", "yes" as unknown as boolean),
    ).rejects.toBeInstanceOf(AccountValidationError);
  });

  it("deletes accounts and invalidates their tokens", async () => {
    const service = await AccountService.open();
    const created = await service.createAccount("alice");
    expect(await service.deleteAccount("alice")).toBe(true);
    expect(await service.deleteAccount("alice")).toBe(false);
    expect(await service.deleteAccount("missing")).toBe(false);
    expect(service.getAccount("alice")).toBeNull();
    expect(service.verifyToken(created.token)).toBeNull();
    expect(service.listAccounts()).toEqual([]);
  });

  it("uses the injectable clock for createdAt and preserves it across mutations", async () => {
    let clock = 1000;
    const service = await AccountService.open({
      now: () => {
        const value = clock;
        clock += 1;
        return value;
      },
    });
    const alice = await service.createAccount("alice");
    const bob = await service.createAccount("bob");
    expect(alice.account.createdAt).toBe(1000);
    expect(bob.account.createdAt).toBe(1001);
    const rotated = await service.rotateToken("alice");
    expect(rotated.account.createdAt).toBe(1000);
    const disabled = await service.setDisabled("bob", true);
    expect(disabled.createdAt).toBe(1001);
  });
});

describe("AccountService persistence", () => {
  it("persists accounts atomically without plaintext tokens and reloads state", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "accounts.json");
    const service = await AccountService.open({ filePath });
    expect(service.listAccounts()).toEqual([]);

    const alice = await service.createAccount("alice", ["player", "builder"]);
    const bob = await service.createAccount("bob");
    const bobRotated = await service.rotateToken("bob");
    const aliceDisabled = await service.setDisabled("alice", true);

    const raw = await readFile(filePath, "utf8");
    expect(raw).not.toContain(alice.token);
    expect(raw).not.toContain(bob.token);
    expect(raw).not.toContain(bobRotated.token);
    expect(raw).toContain("tokenHash");
    const parsed = JSON.parse(raw) as {
      version: number;
      accounts: Array<Record<string, unknown>>;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.accounts).toHaveLength(2);
    expect(parsed.accounts.map((entry) => entry.name)).toEqual(["alice", "bob"]);
    for (const entry of parsed.accounts) {
      expect(entry.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.roles).toBeInstanceOf(Array);
      expect(typeof entry.disabled).toBe("boolean");
      expect(typeof entry.createdAt).toBe("number");
      expect(entry.token).toBeUndefined();
    }

    const reopened = await AccountService.open({ filePath });
    expect(reopened.listAccounts()).toEqual([aliceDisabled, bobRotated.account]);
    expect(reopened.verifyToken(alice.token)).toBeNull();
    expect(reopened.verifyToken(bob.token)).toBeNull();
    expect(reopened.verifyToken(bobRotated.token)).toEqual(bobRotated.account);

    await reopened.setDisabled("alice", false);
    expect(reopened.verifyToken(alice.token)).toEqual(alice.account);

    const charlie = await reopened.createAccount("charlie", ["admin"]);
    const third = await AccountService.open({ filePath });
    expect(third.getAccount("charlie")).toEqual(charlie.account);
    expect(third.verifyToken(charlie.token)).toEqual(charlie.account);
    expect(third.getAccount("alice")?.disabled).toBe(false);
    expect(third.verifyToken(alice.token)).toEqual(alice.account);
  });

  it("starts empty for a missing file and fails fast on corrupt JSON or schema", async () => {
    const dir = await makeTempDir();
    const missingPath = join(dir, "does-not-exist.json");
    const missing = await AccountService.open({ filePath: missingPath });
    expect(missing.listAccounts()).toEqual([]);
    await expect(readFile(missingPath, "utf8")).rejects.toThrow();

    const corruptPath = join(dir, "corrupt.json");
    const corrupt = "{not json";
    await writeFile(corruptPath, corrupt, "utf8");
    await expect(AccountService.open({ filePath: corruptPath })).rejects.toThrow(
      /corrupt accounts JSON/,
    );
    expect(await readFile(corruptPath, "utf8")).toBe(corrupt);

    const validHash = "a".repeat(64);
    const invalidDocs: unknown[] = [
      [],
      {},
      { version: 2, accounts: [] },
      { version: 1, accounts: "nope" },
      {
        version: 1,
        accounts: [
          { name: "bad name", roles: ["player"], disabled: false, createdAt: 1, tokenHash: validHash },
        ],
      },
      {
        version: 1,
        accounts: [{ name: "alice", roles: [], disabled: false, createdAt: 1, tokenHash: validHash }],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["bad role"], disabled: false, createdAt: 1, tokenHash: validHash },
        ],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["player"], disabled: "no", createdAt: 1, tokenHash: validHash },
        ],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["player"], disabled: false, createdAt: "now", tokenHash: validHash },
        ],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["player"], disabled: false, createdAt: 1, tokenHash: "abc" },
        ],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["player"], disabled: false, createdAt: 1, tokenHash: validHash },
          {
            name: "alice",
            roles: ["player"],
            disabled: false,
            createdAt: 2,
            tokenHash: "b".repeat(64),
          },
        ],
      },
      {
        version: 1,
        accounts: [
          { name: "alice", roles: ["player"], disabled: false, createdAt: 1, tokenHash: validHash },
          { name: "bob", roles: ["player"], disabled: false, createdAt: 2, tokenHash: validHash },
        ],
      },
    ];
    for (const [index, doc] of invalidDocs.entries()) {
      const path = join(dir, `invalid-${index}.json`);
      const content = JSON.stringify(doc);
      await writeFile(path, content, "utf8");
      await expect(AccountService.open({ filePath: path })).rejects.toBeInstanceOf(
        AccountValidationError,
      );
      expect(await readFile(path, "utf8")).toBe(content);
    }
  });

  it("serializes concurrent mutations and persists all of them", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "accounts.json");
    const service = await AccountService.open({ filePath });
    const names = Array.from({ length: 12 }, (_, index) => `user-${index}`);
    const created = await Promise.all(
      names.map((name) => service.createAccount(name, ["player"])),
    );
    expect(service.listAccounts().map((account) => account.name)).toEqual(names);

    const [rotated, disabled] = await Promise.all([
      service.rotateToken("user-0"),
      service.setDisabled("user-1", true),
      service.deleteAccount("user-2"),
    ]);
    expect(disabled.disabled).toBe(true);

    const reopened = await AccountService.open({ filePath });
    const expectedNames = names.filter((name) => name !== "user-2");
    expect(reopened.listAccounts().map((account) => account.name)).toEqual(expectedNames);
    expect(reopened.verifyToken(created[0]!.token)).toBeNull();
    expect(reopened.verifyToken(rotated.token)).toEqual(rotated.account);
    expect(reopened.getAccount("user-1")?.disabled).toBe(true);
    expect(reopened.verifyToken(created[1]!.token)).toBeNull();
    expect(reopened.getAccount("user-2")).toBeNull();

    const duplicateResults = await Promise.allSettled([
      service.createAccount("dup"),
      service.createAccount("dup"),
    ]);
    expect(duplicateResults.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = duplicateResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected?.reason).toBeInstanceOf(AccountExistsError);
    const final = await AccountService.open({ filePath });
    expect(final.listAccounts().filter((account) => account.name === "dup")).toHaveLength(1);
  });

  it("rolls back in-memory state when persistence fails", async () => {
    const dir = await makeTempDir();
    const stateDir = join(dir, "state");
    const filePath = join(stateDir, "accounts.json");
    const service = await AccountService.open({ filePath });
    const alice = await service.createAccount("alice");

    // Replace the state directory with a regular file so future saves fail.
    await rm(stateDir, { recursive: true, force: true });
    await writeFile(stateDir, "blocker", "utf8");

    await expect(service.createAccount("bob")).rejects.toThrow(/failed to save accounts/);
    expect(service.listAccounts()).toEqual([alice.account]);
    expect(service.getAccount("bob")).toBeNull();
    expect(service.verifyToken(alice.token)).toEqual(alice.account);

    await expect(service.rotateToken("alice")).rejects.toThrow(/failed to save accounts/);
    expect(service.verifyToken(alice.token)).toEqual(alice.account);

    await expect(service.setDisabled("alice", true)).rejects.toThrow(/failed to save accounts/);
    expect(service.getAccount("alice")?.disabled).toBe(false);

    await expect(service.deleteAccount("alice")).rejects.toThrow(/failed to save accounts/);
    expect(service.getAccount("alice")).toEqual(alice.account);
    expect(service.verifyToken(alice.token)).toEqual(alice.account);
  });

  it("validates options and rejects non-ENOENT read errors", async () => {
    await expect(AccountService.open({ filePath: "" })).rejects.toThrow(/filePath/);
    await expect(
      AccountService.open({ now: 5 as unknown as () => number }),
    ).rejects.toThrow(/now/);
    const dir = await makeTempDir();
    await expect(AccountService.open({ filePath: dir })).rejects.toThrow(/failed to read/);
  });
});

describe("createAccountAuthenticator and WorldServer integration", () => {
  it("authenticates tokens and overrides participantKey with the account name", async () => {
    const service = await AccountService.open();
    const auth = createAccountAuthenticator(service);
    const alice = await service.createAccount("alice");

    expect(
      auth({ connectionId: "c1", token: alice.token, participantKey: "mallory" }),
    ).toEqual({ ok: true, participantKey: "alice", roles: ["player"] });
    expect(auth({ connectionId: "c1" })).toEqual({ ok: false, reason: "unauthorized" });
    expect(auth({ connectionId: "c1", token: "" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(auth({ connectionId: "c1", token: "wrong" })).toEqual({
      ok: false,
      reason: "unauthorized",
    });

    await service.setDisabled("alice", true);
    expect(auth({ connectionId: "c1", token: alice.token })).toEqual({
      ok: false,
      reason: "unauthorized",
    });

    expect(() => createAccountAuthenticator(null as unknown as AccountService)).toThrow(
      /AccountService/,
    );
  });

  it("accepts account tokens in WorldServer, auto-binds on reconnect and never logs tokens", async () => {
    const { logger, lines } = capturingLogger();
    const service = await AccountService.open();
    const alice = await service.createAccount("alice");
    const server = new WorldServer({
      game: accountGame,
      worldId: "accounts-world",
      logger,
      authenticate: createAccountAuthenticator(service),
    });

    const conn = new FakeConnection("c1");
    const welcome = hello(server, conn, { token: alice.token, participantKey: "mallory" });
    expect(welcome).toMatchObject({
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "s1",
      participantKey: "alice",
    });
    const entityId = server.world.findByOwnerKey("alice");
    expect(entityId).toBeDefined();
    expect(welcome.entityId).toBe(entityId);
    expect(server.listSessions()).toHaveLength(1);

    server.detachConnection(conn);
    const reconnected = new FakeConnection("c2");
    const welcomeAgain = hello(server, reconnected, { token: alice.token });
    expect(welcomeAgain).toMatchObject({
      type: "welcome",
      participantKey: "alice",
      entityId,
    });
    expect(server.world.entityCount()).toBe(1);
    expect(server.world.getOwnerKey(entityId!)).toBe("alice");
    server.detachConnection(reconnected);

    const missing = new FakeConnection("missing");
    expect(hello(server, missing, {})).toEqual({ type: "reject", reason: "unauthorized" });
    expect(missing.closed).toBe(true);

    const wrongSecret = "wrong-token-secret-do-not-log";
    const wrong = new FakeConnection("wrong");
    expect(hello(server, wrong, { token: wrongSecret })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(wrong.closed).toBe(true);

    await service.setDisabled("alice", true);
    const disabled = new FakeConnection("disabled");
    expect(hello(server, disabled, { token: alice.token })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(disabled.closed).toBe(true);

    await service.setDisabled("alice", false);
    const rotated = await service.rotateToken("alice");
    const oldToken = new FakeConnection("old-token");
    expect(hello(server, oldToken, { token: alice.token })).toEqual({
      type: "reject",
      reason: "unauthorized",
    });
    expect(oldToken.closed).toBe(true);

    const fresh = new FakeConnection("fresh");
    const welcomeFresh = hello(server, fresh, { token: rotated.token });
    expect(welcomeFresh).toMatchObject({
      type: "welcome",
      participantKey: "alice",
      entityId,
    });
    expect(server.listSessions()).toEqual([
      expect.objectContaining({ participantKey: "alice", entityId }),
    ]);

    const output = lines.join("\n");
    expect(output).toContain("unauthorized");
    for (const secret of [alice.token, rotated.token, wrongSecret]) {
      expect(output).not.toContain(secret);
    }
  });
});
