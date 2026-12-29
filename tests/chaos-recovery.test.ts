import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { createSyntheticGame } from "../scripts/soak-test.js";
import { silentLogger } from "../src/core/logger.js";
import { FileWorldStore } from "../src/persistence/file-store.js";
import { SnapshotValidationError } from "../src/persistence/types.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { WorldHost } from "../src/server/host.js";
import { WsGateway } from "../src/server/ws-gateway.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pw-chaos-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface TestClient {
  ws: WebSocket;
  messages: Array<Record<string, any>>;
  welcome: Record<string, any>;
  closed: Promise<void>;
  send(frame: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function connectClient(url: string, participantKey: string): Promise<TestClient> {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, any>> = [];
  let welcomeResolve: ((message: Record<string, any>) => void) | null = null;
  let welcomeReject: ((error: Error) => void) | null = null;
  const welcomePromise = new Promise<Record<string, any>>((resolve, reject) => {
    welcomeResolve = resolve;
    welcomeReject = reject;
  });
  const closed = new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
  });
  ws.on("message", (data: RawData) => {
    const raw = typeof data === "string" ? data : data.toString();
    const parsed = JSON.parse(raw) as Record<string, any>;
    messages.push(parsed);
    if (parsed.type === "welcome") welcomeResolve?.(parsed);
    if (parsed.type === "reject") welcomeReject?.(new Error(`rejected: ${String(parsed.reason)}`));
  });
  ws.on("error", (error) => welcomeReject?.(error));
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", rejectOpen);
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey,
    }),
  );
  const welcome = await Promise.race([
    welcomePromise,
    sleep(3000).then(() => {
      throw new Error(`timed out waiting for welcome for ${participantKey}`);
    }),
  ]);
  return {
    ws,
    messages,
    welcome,
    closed,
    send(frame: Record<string, unknown>): void {
      ws.send(JSON.stringify(frame));
    },
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "test done");
        await Promise.race([closed, sleep(500)]);
      }
      if ((ws.readyState as number) !== WebSocket.CLOSED) {
        try {
          ws.terminate();
        } catch {
          // already closed
        }
      }
      await Promise.race([closed, sleep(500)]);
    },
  };
}

describe("chaos/recovery integration: real WebSocket clients, saves, corrupt primary and backup", () => {
  it("resumes tick/entities/participant bindings after restart and recovers from a corrupt primary via backup", async () => {
    const dir = await makeTempDir();
    const worldId = "chaos-world";
    const store = new FileWorldStore(dir, { backups: 2 });
    const game = () => createSyntheticGame(200);

    const startHost = async (): Promise<WorldHost> => {
      const host = await WorldHost.create({
        server: {
          game: game(),
          worldId,
          tickRate: 20,
          viewRadius: 24,
          logger: silentLogger(),
        },
        store,
        saveIntervalTicks: 5,
        saveOnStop: true,
        offlineProgress: false,
        logger: silentLogger(),
      });
      return host;
    };

    const host1 = await startHost();
    const gateway1 = new WsGateway({
      server: host1.server,
      port: 0,
      host: "127.0.0.1",
      heartbeatIntervalMs: 0,
      logger: silentLogger(),
    });
    const address1 = await gateway1.start();
    host1.start();
    const url1 = `ws://127.0.0.1:${address1.port}`;
    const alice1 = await connectClient(url1, "alice");
    const bob1 = await connectClient(url1, "bob");
    const aliceEntity = alice1.welcome.entityId as number;
    const bobEntity = bob1.welcome.entityId as number;
    expect(typeof aliceEntity).toBe("number");
    expect(typeof bobEntity).toBe("number");

    alice1.send({
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
      requestId: "r1",
    });
    await waitFor(() => host1.tick >= 11, 5000, "auto-saves and ticks");
    await host1.saveNow();
    const beforeRestartTick = host1.tick;
    const beforeRestartEntities = host1.server.world.entityCount();
    expect(beforeRestartEntities).toBe(202);
    const saved = await store.load(worldId);
    expect(saved).not.toBeNull();
    expect(saved!.entities.length).toBe(202);

    await alice1.close();
    await bob1.close();
    await gateway1.close();
    await host1.stop();

    // Restart: snapshot restored, same world tick/entity count, participants
    // reconnect to their existing owned entities (no duplicates).
    const host2 = await startHost();
    expect(host2.tick).toBeGreaterThanOrEqual(beforeRestartTick);
    expect(host2.server.world.entityCount()).toBe(202);
    const gateway2 = new WsGateway({
      server: host2.server,
      port: 0,
      host: "127.0.0.1",
      heartbeatIntervalMs: 0,
      logger: silentLogger(),
    });
    const address2 = await gateway2.start();
    host2.start();
    const url2 = `ws://127.0.0.1:${address2.port}`;
    const alice2 = await connectClient(url2, "alice");
    const bob2 = await connectClient(url2, "bob");
    expect(alice2.welcome.entityId).toBe(aliceEntity);
    expect(bob2.welcome.entityId).toBe(bobEntity);
    expect(host2.server.world.entityCount()).toBe(202);
    alice2.send({
      type: "command",
      name: "move",
      payload: { dx: 0, dy: 1 },
      requestId: "r2",
    });
    await waitFor(
      () => alice2.messages.some((message) => message.type === "commandResult" && message.ok === true),
      3000,
      "command result after reconnect",
    );

    await alice2.close();
    await bob2.close();
    await gateway2.close();
    await host2.stop();
    expect(host2.saves).toBeGreaterThanOrEqual(1);

    // Corrupt the primary snapshot: startup must fail fast without overwriting,
    // and the backup must be recoverable through the operator restore helper.
    const primaryPath = join(dir, `${worldId}.json`);
    const backupPath = join(dir, `${worldId}.json.bak.1`);
    const backupBefore = await store.loadBackup(worldId, 1);
    expect(backupBefore).not.toBeNull();
    const garbage = Buffer.from("{ corrupt-chaos-primary\n", "utf8");
    await writeFile(primaryPath, garbage);

    await expect(startHost()).rejects.toBeInstanceOf(SnapshotValidationError);
    const primaryAfter = await readFile(primaryPath);
    expect(primaryAfter.equals(garbage)).toBe(true);
    expect((await readFile(backupPath)).length).toBeGreaterThan(0);

    const { restoreBackup } = await import("../scripts/restore-backup.js");
    const restoreResult = await restoreBackup({
      backend: "file",
      dataDir: dir,
      worldId,
      stepsBack: 1,
      apply: true,
      backups: 2,
      out: () => {},
    });
    expect(restoreResult.applied).toBe(true);
    expect(restoreResult.backup.tick).toBe(backupBefore!.tick);
    expect(restoreResult.backup.entities).toBe(backupBefore!.entities.length);

    const host3 = await startHost();
    expect(host3.tick).toBeGreaterThanOrEqual(backupBefore!.tick);
    expect(host3.server.world.entityCount()).toBe(backupBefore!.entities.length);
    const gateway3 = new WsGateway({
      server: host3.server,
      port: 0,
      host: "127.0.0.1",
      heartbeatIntervalMs: 0,
      logger: silentLogger(),
    });
    const address3 = await gateway3.start();
    host3.start();
    const alice3 = await connectClient(`ws://127.0.0.1:${address3.port}`, "alice");
    expect(alice3.welcome.entityId).toBe(aliceEntity);
    expect(host3.server.world.entityCount()).toBe(backupBefore!.entities.length);
    await alice3.close();
    await gateway3.close();
    await host3.stop();
  }, 30_000);
});
