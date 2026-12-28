import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoGame } from "../games/demo/index.js";
import { createLogger, silentLogger, type Logger } from "../src/core/logger.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { AccountService } from "../src/server/accounts.js";
import { WorldHost } from "../src/server/host.js";
import { OpsServer } from "../src/server/ops-server.js";
import { WorldManager } from "../src/server/world-manager.js";

const hosts: WorldHost[] = [];
const managers: WorldManager[] = [];
const servers: OpsServer[] = [];
const tempDirs: string[] = [];

async function makeHost(): Promise<WorldHost> {
  const host = await WorldHost.create({
    server: { game: demoGame, worldId: "ops-world", tickRate: 20 },
    saveOnStop: false,
    logger: silentLogger(),
  });
  hosts.push(host);
  return host;
}

async function makeManager(): Promise<WorldManager> {
  const manager = await WorldManager.create({
    worlds: [
      {
        worldId: "alpha",
        server: { game: demoGame, tickRate: 20 },
        store: new MemoryWorldStore(),
        saveOnStop: false,
      },
      {
        worldId: "beta",
        server: { game: demoGame, tickRate: 50 },
        store: new MemoryWorldStore(),
        saveOnStop: false,
      },
    ],
    logger: silentLogger(),
  });
  managers.push(manager);
  return manager;
}

async function startOps(options: {
  host?: WorldHost;
  manager?: WorldManager;
  adminToken?: string;
  accounts?: AccountService;
  logger?: Logger;
}): Promise<{ server: OpsServer; base: string }> {
  const server = new OpsServer({
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.manager !== undefined ? { manager: options.manager } : {}),
    port: 0,
    ...(options.adminToken !== undefined ? { adminToken: options.adminToken } : {}),
    ...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
    logger: options.logger ?? silentLogger(),
  });
  const addr = await server.start();
  servers.push(server);
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger("ops-accounts-test", {
    level: "debug",
    sink: (_level, line) => {
      lines.push(line);
    },
  });
  return { logger, lines };
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-ops-accounts-"));
  tempDirs.push(dir);
  return dir;
}

async function jsonBody<T = Record<string, any>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function postJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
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
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // best effort
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OpsServer account admin endpoints", () => {
  it("manages the account lifecycle with bearer auth and never exposes hashes or logs tokens", async () => {
    const host = await makeHost();
    const accounts = await AccountService.open({ now: () => 123456 });
    const { logger, lines } = capturingLogger();
    const { base } = await startOps({ host, accounts, adminToken: "admin-secret", logger });
    const auth = { Authorization: "Bearer admin-secret" };
    const tokens: string[] = [];

    // Auth checks.
    const badHeaders: Array<Record<string, string>> = [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: "Basic admin-secret" },
    ];
    for (const headers of badHeaders) {
      const listRes = await fetch(`${base}/admin/accounts`, { headers });
      expect(listRes.status).toBe(401);
      expect(await jsonBody(listRes)).toEqual({ error: "unauthorized" });
      const createRes = await postJson(base, "/admin/accounts", { name: "alice" }, headers);
      expect(createRes.status).toBe(401);
      expect(await jsonBody(createRes)).toEqual({ error: "unauthorized" });
    }
    expect(accounts.listAccounts()).toEqual([]);

    const initialList = await fetch(`${base}/admin/accounts`, { headers: auth });
    expect(initialList.status).toBe(200);
    expect(initialList.headers.get("cache-control")).toBe("no-store");
    expect(await jsonBody(initialList)).toEqual({ accounts: [] });

    // Create account (token returned once, roles deduped).
    const createRes = await postJson(
      base,
      "/admin/accounts",
      { name: "alice", roles: ["admin", "builder", "admin"] },
      auth,
    );
    expect(createRes.status).toBe(201);
    const createText = await createRes.text();
    expect(createText).not.toContain("tokenHash");
    const created = JSON.parse(createText) as {
      account: Record<string, any>;
      token: string;
    };
    expect(created.account).toEqual({
      name: "alice",
      roles: ["admin", "builder"],
      disabled: false,
      createdAt: 123456,
    });
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(accounts.verifyToken(created.token)).toEqual(created.account);
    tokens.push(created.token);

    const bobCreate = await postJson(base, "/admin/accounts", { name: "bob" }, auth);
    expect(bobCreate.status).toBe(201);
    const bob = await jsonBody(bobCreate);
    expect(bob.account).toEqual({
      name: "bob",
      roles: ["player"],
      disabled: false,
      createdAt: 123456,
    });
    expect(bob.token).not.toBe(created.token);
    tokens.push(bob.token);

    // URL-encoded account names are decoded safely.
    const dottedCreate = await postJson(base, "/admin/accounts", { name: "a.b_c-1" }, auth);
    expect(dottedCreate.status).toBe(201);
    const dotted = await jsonBody(dottedCreate);
    tokens.push(dotted.token);
    const dottedRotate = await fetch(`${base}/admin/accounts/a%2Eb_c%2D1/rotate`, {
      method: "POST",
      headers: auth,
    });
    expect(dottedRotate.status).toBe(200);
    const dottedRotated = await jsonBody(dottedRotate);
    expect(dottedRotated.account.name).toBe("a.b_c-1");
    expect(accounts.verifyToken(dotted.token)).toBeNull();
    expect(accounts.verifyToken(dottedRotated.token)).toEqual(dottedRotated.account);
    tokens.push(dottedRotated.token);
    const dottedDelete = await fetch(`${base}/admin/accounts/a%2Eb_c%2D1`, {
      method: "DELETE",
      headers: auth,
    });
    expect(dottedDelete.status).toBe(200);
    expect(await jsonBody(dottedDelete)).toEqual({ ok: true, deleted: true });

    // Duplicate and invalid create requests.
    const duplicate = await postJson(base, "/admin/accounts", { name: "alice" }, auth);
    expect(duplicate.status).toBe(409);
    expect(await jsonBody(duplicate)).toEqual({ error: "account_exists" });

    const invalidJson = await postJson(base, "/admin/accounts", "{bad", auth);
    expect(invalidJson.status).toBe(400);
    expect(await jsonBody(invalidJson)).toEqual({ error: "invalid_json" });

    const invalidBodies: Array<{ body: unknown; message?: RegExp }> = [
      { body: "null" },
      { body: "[]" },
      { body: {} },
      { body: { name: 42 } },
      { body: { name: "bad name" }, message: /Invalid account name/ },
      { body: { name: "charlie", roles: "admin" } },
      { body: { name: "charlie", roles: [1] } },
      { body: { name: "charlie", roles: [] }, message: /at least one role/ },
      { body: { name: "charlie", roles: ["bad role"] }, message: /Invalid role/ },
    ];
    for (const testCase of invalidBodies) {
      const res = await postJson(base, "/admin/accounts", testCase.body, auth);
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toBe("invalid_request");
      expect(typeof body.message).toBe("string");
      if (testCase.message !== undefined) {
        expect(body.message).toMatch(testCase.message);
      }
    }
    const oversized = await postJson(base, "/admin/accounts", "x".repeat(70 * 1024), auth);
    expect(oversized.status).toBe(413);
    expect(await jsonBody(oversized)).toEqual({ error: "payload_too_large" });

    // List never exposes tokens or hashes.
    const listRes = await fetch(`${base}/admin/accounts`, { headers: auth });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("tokenHash");
    for (const token of tokens) {
      expect(listText).not.toContain(token);
    }
    expect(JSON.parse(listText)).toEqual({ accounts: accounts.listAccounts() });
    expect(accounts.listAccounts().map((account) => account.name)).toEqual(["alice", "bob"]);

    // Rotate.
    const rotateRes = await fetch(`${base}/admin/accounts/alice/rotate`, {
      method: "POST",
      headers: auth,
    });
    expect(rotateRes.status).toBe(200);
    const rotatedText = await rotateRes.text();
    expect(rotatedText).not.toContain("tokenHash");
    const rotated = JSON.parse(rotatedText) as {
      account: Record<string, any>;
      token: string;
    };
    expect(rotated.account).toEqual(created.account);
    expect(rotated.token).not.toBe(created.token);
    expect(accounts.verifyToken(created.token)).toBeNull();
    expect(accounts.verifyToken(rotated.token)).toEqual(rotated.account);
    tokens.push(rotated.token);

    // Disable / enable.
    const disableRes = await fetch(`${base}/admin/accounts/alice/disable`, {
      method: "POST",
      headers: auth,
    });
    expect(disableRes.status).toBe(200);
    expect(await jsonBody(disableRes)).toEqual({
      account: { ...rotated.account, disabled: true },
    });
    expect(accounts.verifyToken(rotated.token)).toBeNull();

    const enableRes = await fetch(`${base}/admin/accounts/alice/enable`, {
      method: "POST",
      headers: auth,
    });
    expect(enableRes.status).toBe(200);
    expect(await jsonBody(enableRes)).toEqual({ account: rotated.account });
    expect(accounts.verifyToken(rotated.token)).toEqual(rotated.account);

    await accounts.setDisabled("bob", true);
    tokens.push(bob.token);

    // Delete.
    const deleteRes = await fetch(`${base}/admin/accounts/bob`, {
      method: "DELETE",
      headers: auth,
    });
    expect(deleteRes.status).toBe(200);
    expect(await jsonBody(deleteRes)).toEqual({ ok: true, deleted: true });
    expect(accounts.getAccount("bob")).toBeNull();
    const deleteAgain = await fetch(`${base}/admin/accounts/bob`, {
      method: "DELETE",
      headers: auth,
    });
    expect(deleteAgain.status).toBe(404);
    expect(await jsonBody(deleteAgain)).toEqual({ error: "account_not_found" });

    // Unknown accounts.
    for (const [path, method] of [
      ["/admin/accounts/missing/rotate", "POST"],
      ["/admin/accounts/missing/disable", "POST"],
      ["/admin/accounts/missing/enable", "POST"],
      ["/admin/accounts/missing", "DELETE"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers: auth });
      expect(res.status).toBe(404);
      expect(await jsonBody(res)).toEqual({ error: "account_not_found" });
    }

    // Wrong methods (checked before auth) and unknown routes.
    for (const [path, method, headers] of [
      ["/admin/accounts", "DELETE", auth],
      ["/admin/accounts", "PUT", auth],
      ["/admin/accounts/alice", "GET", auth],
      ["/admin/accounts/alice", "POST", auth],
      ["/admin/accounts/alice/rotate", "GET", auth],
      ["/admin/accounts/alice/disable", "GET", auth],
      ["/admin/accounts/alice/enable", "GET", {}],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers });
      expect(res.status).toBe(405);
      expect(await jsonBody(res)).toEqual({ error: "method_not_allowed" });
    }
    const deleteCollection = await fetch(`${base}/admin/accounts`, {
      method: "DELETE",
      headers: auth,
    });
    expect(deleteCollection.headers.get("allow")).toBe("GET, POST");

    for (const path of [
      "/admin/accounts/",
      "/admin/accounts/alice/unknown",
      "/admin/accounts/alice/rotate/extra",
      "/admin/accounts/alice/delete",
      "/admin/accounts/%E0%A4%A/rotate",
      "/admin/accounts/a%2Fb/rotate",
    ]) {
      const res = await fetch(`${base}${path}`, { headers: auth });
      expect(res.status).toBe(404);
      expect(await jsonBody(res)).toEqual({ error: "not_found" });
    }

    const output = lines.join("\n");
    for (const secret of [...tokens, "admin-secret"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain("tokenHash");
  });

  it("returns 503 admin_disabled / accounts_disabled and 401 as configured", async () => {
    const host = await makeHost();
    const accounts = await AccountService.open();
    const routeCases: Array<[string, string, string?]> = [
      ["/admin/accounts", "GET"],
      ["/admin/accounts", "POST", JSON.stringify({ name: "alice" })],
      ["/admin/accounts/alice/rotate", "POST"],
      ["/admin/accounts/alice/disable", "POST"],
      ["/admin/accounts/alice/enable", "POST"],
      ["/admin/accounts/alice", "DELETE"],
    ];

    const noAdminToken = await startOps({ host, accounts });
    for (const [path, method, body] of routeCases) {
      const res = await fetch(`${noAdminToken.base}${path}`, {
        method,
        ...(body !== undefined
          ? { headers: { "Content-Type": "application/json" }, body }
          : {}),
      });
      expect(res.status).toBe(503);
      expect(await jsonBody(res)).toEqual({ error: "admin_disabled" });
    }

    const noAccounts = await startOps({ host, adminToken: "tok" });
    for (const [path, method, body] of routeCases) {
      const res = await fetch(`${noAccounts.base}${path}`, {
        method,
        headers: {
          Authorization: "Bearer tok",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      expect(res.status).toBe(503);
      expect(await jsonBody(res)).toEqual({ error: "accounts_disabled" });
    }

    const enabled = await startOps({ host, accounts, adminToken: "tok" });
    for (const [path, method, body] of routeCases) {
      for (const headers of [
        {},
        { Authorization: "Bearer wrong" },
      ] as Array<Record<string, string>>) {
        const res = await fetch(`${enabled.base}${path}`, {
          method,
          headers: {
            ...headers,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body } : {}),
        });
        expect(res.status).toBe(401);
        expect(await jsonBody(res)).toEqual({ error: "unauthorized" });
      }
    }
    expect(accounts.listAccounts()).toEqual([]);
  });

  it("returns 500 and keeps state consistent when account persistence fails", async () => {
    const dir = await makeTempDir();
    const stateDir = join(dir, "state");
    const accounts = await AccountService.open({ filePath: join(stateDir, "accounts.json") });
    await writeFile(stateDir, "blocker", "utf8");

    const host = await makeHost();
    const { logger, lines } = capturingLogger();
    const { base } = await startOps({ host, accounts, adminToken: "tok", logger });
    const auth = { Authorization: "Bearer tok" };

    const createRes = await postJson(base, "/admin/accounts", { name: "alice" }, auth);
    expect(createRes.status).toBe(500);
    const body = await jsonBody(createRes);
    expect(body.error).toBe("persistence_failed");
    expect(typeof body.message).toBe("string");
    expect(accounts.listAccounts()).toEqual([]);

    const listRes = await fetch(`${base}/admin/accounts`, { headers: auth });
    expect(listRes.status).toBe(200);
    expect(await jsonBody(listRes)).toEqual({ accounts: [] });
    expect(lines.join("\n")).not.toContain("tokenHash");
  });

  it("works the same for a multi-world OpsServer", async () => {
    const manager = await makeManager();
    const accounts = await AccountService.open();
    const { logger, lines } = capturingLogger();
    const { base } = await startOps({ manager, accounts, adminToken: "mw-secret", logger });
    const auth = { Authorization: "Bearer mw-secret" };
    const tokens: string[] = [];

    const unauth = await fetch(`${base}/admin/accounts`);
    expect(unauth.status).toBe(401);
    expect(await jsonBody(unauth)).toEqual({ error: "unauthorized" });

    const initial = await fetch(`${base}/admin/accounts`, { headers: auth });
    expect(initial.status).toBe(200);
    expect(await jsonBody(initial)).toEqual({ accounts: [] });

    const createRes = await postJson(base, "/admin/accounts", { name: "alice" }, auth);
    expect(createRes.status).toBe(201);
    const created = await jsonBody(createRes);
    expect(created.account).toEqual({
      name: "alice",
      roles: ["player"],
      disabled: false,
      createdAt: created.account.createdAt,
    });
    expect(typeof created.token).toBe("string");
    tokens.push(created.token);
    expect(accounts.verifyToken(created.token)).toEqual(created.account);

    const listText = await (await fetch(`${base}/admin/accounts`, { headers: auth })).text();
    expect(listText).not.toContain("tokenHash");
    expect(listText).not.toContain(created.token);
    expect(JSON.parse(listText)).toEqual({ accounts: [created.account] });

    const rotateRes = await fetch(`${base}/admin/accounts/alice/rotate`, {
      method: "POST",
      headers: auth,
    });
    expect(rotateRes.status).toBe(200);
    const rotated = await jsonBody(rotateRes);
    expect(rotated.token).not.toBe(created.token);
    tokens.push(rotated.token);
    expect(accounts.verifyToken(created.token)).toBeNull();
    expect(accounts.verifyToken(rotated.token)).toEqual(rotated.account);

    const disableRes = await fetch(`${base}/admin/accounts/alice/disable`, {
      method: "POST",
      headers: auth,
    });
    expect(disableRes.status).toBe(200);
    expect((await jsonBody(disableRes)).account.disabled).toBe(true);
    expect(accounts.verifyToken(rotated.token)).toBeNull();

    const enableRes = await fetch(`${base}/admin/accounts/alice/enable`, {
      method: "POST",
      headers: auth,
    });
    expect(enableRes.status).toBe(200);
    expect((await jsonBody(enableRes)).account.disabled).toBe(false);
    expect(accounts.verifyToken(rotated.token)).toEqual(rotated.account);

    const invalidRes = await postJson(base, "/admin/accounts", { name: 5 }, auth);
    expect(invalidRes.status).toBe(400);
    expect((await jsonBody(invalidRes)).error).toBe("invalid_request");

    const duplicateRes = await postJson(base, "/admin/accounts", { name: "alice" }, auth);
    expect(duplicateRes.status).toBe(409);
    expect(await jsonBody(duplicateRes)).toEqual({ error: "account_exists" });

    const unknownRes = await fetch(`${base}/admin/accounts/nobody/rotate`, {
      method: "POST",
      headers: auth,
    });
    expect(unknownRes.status).toBe(404);
    expect(await jsonBody(unknownRes)).toEqual({ error: "account_not_found" });

    const wrongMethod = await fetch(`${base}/admin/accounts/alice/rotate`, { headers: auth });
    expect(wrongMethod.status).toBe(405);
    expect(await jsonBody(wrongMethod)).toEqual({ error: "method_not_allowed" });

    const deleteRes = await fetch(`${base}/admin/accounts/alice`, {
      method: "DELETE",
      headers: auth,
    });
    expect(deleteRes.status).toBe(200);
    expect(await jsonBody(deleteRes)).toEqual({ ok: true, deleted: true });
    expect(accounts.getAccount("alice")).toBeNull();

    const withoutAccounts = await startOps({ manager, adminToken: "mw-secret" });
    const disabledRes = await fetch(`${withoutAccounts.base}/admin/accounts`, { headers: auth });
    expect(disabledRes.status).toBe(503);
    expect(await jsonBody(disabledRes)).toEqual({ error: "accounts_disabled" });

    const output = lines.join("\n");
    for (const secret of [...tokens, "mw-secret"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain("tokenHash");
  });
});
