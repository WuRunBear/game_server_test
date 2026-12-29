import { afterEach, describe, expect, it } from "vitest";
import { demoGame, Intent, Player, Score } from "../games/demo/index.js";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import { defineGame, type GameContext, type SessionInfo } from "../src/game/definition.js";
import { MemoryWorldStore } from "../src/persistence/memory-store.js";
import { parseClientMessage, PROTOCOL_VERSION } from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { TransferError } from "../src/server/transfer.js";
import { WorldManager, type ManagedWorldEntry } from "../src/server/world-manager.js";
import { WorldServer } from "../src/server/world-server.js";

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;

  constructor(id = "c1") {
    this.id = id;
  }

  send(raw: string): void {
    this.sent.push(raw);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }

  messages(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

function join(host: { server: WorldServer }, conn: FakeConnection, participantKey: string, transferTicket?: string): Record<string, any> {
  host.server.attachConnection(conn);
  host.server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey,
      ...(transferTicket !== undefined ? { transferTicket } : {}),
    }),
  );
  const messages = conn.messages();
  return messages[messages.length - 1] ?? {};
}

const managers: WorldManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try {
      await manager.stop();
    } catch {
      // best effort
    }
  }
});

async function makeDemoManager(
  worldIds: readonly string[] = ["alpha", "beta"],
  extraServerOptions?: Record<string, unknown>,
): Promise<WorldManager> {
  const worlds: ManagedWorldEntry[] = worldIds.map((worldId) => ({
    worldId,
    server: {
      game: demoGame,
      viewRadius: 100,
      ...(extraServerOptions ?? {}),
    },
    store: new MemoryWorldStore(),
    saveOnStop: false,
  }));
  const manager = await WorldManager.create({ worlds, logger: silentLogger() });
  managers.push(manager);
  return manager;
}

describe("cross-world transfer in-process", () => {
  it("exports/imports the owned entity state, skips persist:false, notifies and closes source, and enforces one-time ticket", async () => {
    const manager = await makeDemoManager();
    const alpha = manager.require("alpha");
    const beta = manager.require("beta");
    const conn = new FakeConnection("alpha-alice");
    const welcome = join(alpha, conn, "alice");
    expect(welcome.type).toBe("welcome");
    const alphaEntityId = welcome.entityId as number;
    expect(alpha.server.world.findByOwnerKey("alice")).toBe(alphaEntityId);

    // Mutate persisted/replicated state and transient state before transfer.
    alpha.server.world.updateTransform(alphaEntityId, { x: 7.5, y: -2.25 });
    alpha.server.world.setComponent(alphaEntityId, Score, { value: 42 });
    alpha.server.world.setComponent(alphaEntityId, Intent, { dx: 1, dy: 0 });

    const receipt = await manager.requestParticipantTransfer("alpha", "alice", "beta");
    expect(receipt.sourceWorldId).toBe("alpha");
    expect(receipt.targetWorldId).toBe("beta");
    expect(receipt.participantKey).toBe("alice");
    expect(receipt.delivered).toBe(true);
    expect(receipt.entityTransferred).toBe(true);
    expect(receipt.ticket.length).toBeGreaterThanOrEqual(32);
    expect(receipt.ticketFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(receipt.expiresAtTick).toBeGreaterThan(0);

    // Source cleanup: leave hook ran, session removed, entity destroyed, connection closed.
    expect(alpha.server.world.findByOwnerKey("alice")).toBeUndefined();
    expect(alpha.server.listSessions()).toHaveLength(0);
    expect(conn.closed).toBe(true);
    expect(conn.closeCode).toBe(4002);
    expect(conn.closeReason).toBe("transferred");
    expect(conn.sent.join("\n")).not.toContain("Score");

    // Transfer event attached to a state frame with the documented payload.
    const eventStates = conn.messages().filter((message) => message.type === "state");
    const transferEvent = eventStates
      .flatMap((message) => (message.events ?? []) as Array<Record<string, any>>)
      .find((event) => event.name === "transfer");
    expect(transferEvent).toBeDefined();
    expect(transferEvent!.payload).toEqual({
      targetWorldId: "beta",
      ticket: receipt.ticket,
      expiresAtTick: receipt.expiresAtTick,
    });

    // Destination has imported the entity with persisted/replicated components only.
    const destEntityId = beta.server.world.findByOwnerKey("alice");
    expect(typeof destEntityId).toBe("number");
    expect(beta.server.world.getKind(destEntityId!)).toBe("player");
    expect(beta.server.world.getTransform(destEntityId!)).toEqual({
      x: 7.5,
      y: -2.25,
      space: "default",
    });
    expect(beta.server.world.getComponent(destEntityId!, Player)).toEqual({
      color: "#4ade80",
    });
    expect(beta.server.world.getComponent(destEntityId!, Score)).toEqual({ value: 42 });
    expect(beta.server.world.getComponent(destEntityId!, Intent)).toBeUndefined();

    // Reconnect to destination with ticket binds the preserved entity.
    const betaConn = new FakeConnection("beta-alice");
    const betaWelcome = join(beta, betaConn, "alice", receipt.ticket);
    expect(betaWelcome.type).toBe("welcome");
    expect(betaWelcome.entityId).toBe(destEntityId);
    expect(betaWelcome.participantKey).toBe("alice");
    expect(beta.server.transferTicketCount).toBe(0);
    beta.step();
    const fullState = betaConn
      .messages()
      .find((message) => message.type === "state" && message.full === true);
    expect(fullState).toBeDefined();
    expect(fullState!.upsert[String(destEntityId)]?.components.Score).toEqual({ value: 42 });

    // Replay is rejected: the ticket is single-use.
    const replay = new FakeConnection("beta-replay");
    const replayLast = join(beta, replay, "alice", receipt.ticket);
    expect(replayLast).toEqual({ type: "reject", reason: "transfer_invalid" });
    expect(replay.closed).toBe(true);

    // Raw ticket never appears in audit output; digest/fingerprint is recorded instead.
    const auditJson = JSON.stringify(manager.auditLog.recent());
    expect(auditJson).not.toContain(receipt.ticket);
    expect(auditJson).toContain(receipt.ticketFingerprint);
  });

  it("keeps the source untouched on destination conflict or incompatible games/components", async () => {
    const manager = await makeDemoManager();
    const alpha = manager.require("alpha");
    const beta = manager.require("beta");
    const conn = new FakeConnection("alpha-alice");
    const welcome = join(alpha, conn, "alice");
    const sourceEntityId = welcome.entityId as number;
    const sentBefore = conn.sent.length;

    // Destination conflict: beta already owns an entity for alice.
    beta.server.world.createEntity("player", { ownerKey: "alice" });
    await expect(
      manager.requestParticipantTransfer("alpha", "alice", "beta"),
    ).rejects.toMatchObject({ code: "destination_conflict" });
    expect(alpha.server.world.findByOwnerKey("alice")).toBe(sourceEntityId);
    expect(alpha.server.listSessions()).toHaveLength(1);
    expect(conn.closed).toBe(false);
    expect(conn.sent.length).toBe(sentBefore);
    expect(beta.server.transferTicketCount).toBe(0);

    // Removing the conflict allows a retry to succeed.
    beta.server.world.destroyEntity(beta.server.world.findByOwnerKey("alice")!);
    const receipt = await manager.requestParticipantTransfer("alpha", "alice", "beta");
    expect(receipt.delivered).toBe(true);
    expect(alpha.server.world.findByOwnerKey("alice")).toBeUndefined();

    // Incompatible game id.
    const otherGame = defineGame({ id: "other-game", components: [Player, Score, Intent] });
    const otherManager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "other",
          server: { game: otherGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(otherManager);
    const otherAlpha = otherManager.require("alpha");
    const bobConn = new FakeConnection("other-alpha-bob");
    join(otherAlpha, bobConn, "bob");
    const bobEid = otherAlpha.server.world.findByOwnerKey("bob")!;
    await expect(
      otherManager.requestParticipantTransfer("alpha", "bob", "other"),
    ).rejects.toMatchObject({ code: "incompatible_game" });
    expect(otherAlpha.server.world.findByOwnerKey("bob")).toBe(bobEid);
    expect(otherAlpha.server.listSessions()).toHaveLength(1);
    expect(otherManager.require("other").server.world.entityCount()).toBe(0);

    // Same game id but destination is missing a component present in the payload.
    const missingComponentGame = defineGame({
      id: "demo",
      components: [Player, Intent],
    });
    const missingManager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: missingComponentGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(missingManager);
    const mAlpha = missingManager.require("alpha");
    const mConn = new FakeConnection("missing-alpha-carol");
    join(mAlpha, mConn, "carol");
    const carolEid = mAlpha.server.world.findByOwnerKey("carol")!;
    await expect(
      missingManager.requestParticipantTransfer("alpha", "carol", "beta"),
    ).rejects.toMatchObject({ code: "incompatible_components", message: expect.stringContaining("Score") });
    expect(mAlpha.server.world.findByOwnerKey("carol")).toBe(carolEid);
    expect(mAlpha.server.listSessions()).toHaveLength(1);
    expect(missingManager.require("beta").server.world.entityCount()).toBe(0);
  });

  it("rejects expired tickets, wrong-world/wrong-participant tickets, and allows retry after wrong participant", async () => {
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: demoGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: demoGame, transferTicketTtlTicks: 2 },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "gamma",
          server: { game: demoGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const alpha = manager.require("alpha");
    const beta = manager.require("beta");
    const gamma = manager.require("gamma");
    const alphaConn = new FakeConnection("alpha-alice");
    join(alpha, alphaConn, "alice");
    const receipt = await manager.requestParticipantTransfer("alpha", "alice", "beta");
    expect(receipt.expiresAtTick).toBe(2);

    // Wrong world (ticket not present on alpha).
    const wrongWorld = new FakeConnection("alpha-wrong-world");
    expect(join(alpha, wrongWorld, "alice", receipt.ticket)).toEqual({
      type: "reject",
      reason: "transfer_invalid",
    });

    // Wrong participant on the correct destination rejects without consuming the ticket.
    const wrongParticipant = new FakeConnection("beta-mallory");
    expect(join(beta, wrongParticipant, "mallory", receipt.ticket)).toEqual({
      type: "reject",
      reason: "transfer_invalid",
    });
    expect(beta.server.transferTicketCount).toBe(1);

    // Advance destination past expiry; the rejection reason is transfer_expired.
    beta.step();
    beta.step();
    beta.step();
    expect(beta.tick).toBe(3);
    expect(beta.server.transferTicketCount).toBe(0);
    const expired = new FakeConnection("beta-alice-expired");
    expect(join(beta, expired, "alice", receipt.ticket)).toEqual({
      type: "reject",
      reason: "transfer_expired",
    });
    // Expiry rejects the stale ticket but preserves the imported entity in the destination.
    expect(beta.server.world.findByOwnerKey("alice")).toBeDefined();

    // A fresh transfer to another world succeeds and the legitimate ticket works.
    const secondConn = new FakeConnection("alpha-alice-2");
    join(alpha, secondConn, "alice");
    const second = await manager.requestParticipantTransfer("alpha", "alice", "gamma");
    const legit = new FakeConnection("gamma-alice-legit");
    const welcome = join(gamma, legit, "alice", second.ticket);
    expect(welcome.type).toBe("welcome");
    expect(welcome.participantKey).toBe("alice");
  });

  it("supports offline transfer, preserves persisted owner/server-only components, and runs leave cleanup with entity intact", async () => {
    const Note = defineComponent<{ text: string }>("Note", { replicated: false, persist: true });
    const OwnerToken = defineComponent<{ value: number }>("OwnerToken", {
      replicated: "owner",
      persist: true,
    });
    const Scratch = defineComponent<{ temp: boolean }>("Scratch", {
      replicated: true,
      persist: false,
    });
    const leaveObservations: Array<{ entityId: number | null; entityPresent: boolean }> = [];
    const customGame = defineGame({
      id: "custom-transfer",
      components: [Note, OwnerToken, Scratch],
      onCreate(): void {},
      onJoin(ctx: GameContext, session: SessionInfo): void {
        if (session.entityId !== null) return;
        const eid = ctx.world.createEntity("avatar", {
          ownerKey: session.participantKey,
          transform: { x: 1, y: 2, space: "default" },
          components: [
            [Note, { text: "hello" }],
            [OwnerToken, { value: 9 }],
            [Scratch, { temp: true }],
          ],
        });
        ctx.bindEntity(session.sessionId, eid);
      },
      onLeave(_ctx: GameContext, session: SessionInfo): void {
        leaveObservations.push({
          entityId: session.entityId,
          entityPresent:
            session.entityId !== null && _ctx.world.hasEntity(session.entityId),
        });
      },
    });
    const manager = await WorldManager.create({
      worlds: [
        {
          worldId: "alpha",
          server: { game: customGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
        {
          worldId: "beta",
          server: { game: customGame },
          store: new MemoryWorldStore(),
          saveOnStop: false,
        },
      ],
      logger: silentLogger(),
    });
    managers.push(manager);
    const alpha = manager.require("alpha");
    const beta = manager.require("beta");
    const conn = new FakeConnection("alpha-dave");
    const welcome = join(alpha, conn, "dave");
    expect(welcome.type).toBe("welcome");

    // Disconnect first so the transfer is offline (no active session/event).
    alpha.server.detachConnection(conn);
    expect(alpha.server.listSessions()).toHaveLength(0);
    const ownedId = alpha.server.world.findByOwnerKey("dave")!;
    const receipt = await manager.requestParticipantTransfer("alpha", "dave", "beta");
    expect(receipt.delivered).toBe(false);
    expect(receipt.entityTransferred).toBe(true);
    expect(alpha.server.world.findByOwnerKey("dave")).toBeUndefined();
    expect(beta.server.world.findByOwnerKey("dave")).toBeDefined();
    const destEntity = beta.server.world.findByOwnerKey("dave")!;
    expect(beta.server.world.getComponent(destEntity, Note)).toEqual({ text: "hello" });
    expect(beta.server.world.getComponent(destEntity, OwnerToken)).toEqual({ value: 9 });
    expect(beta.server.world.getComponent(destEntity, Scratch)).toBeUndefined();

    // Join destination via ticket; then transfer online to verify onLeave observes entity.
    const betaConn = new FakeConnection("beta-dave");
    expect(join(beta, betaConn, "dave", receipt.ticket).type).toBe("welcome");
    const observationsBefore = leaveObservations.length;
    const onlineReceipt = await manager.requestParticipantTransfer("beta", "dave", "alpha");
    expect(onlineReceipt.delivered).toBe(true);
    expect(leaveObservations.length).toBe(observationsBefore + 1);
    expect(leaveObservations[leaveObservations.length - 1]).toEqual({
      entityId: destEntity,
      entityPresent: true,
    });
  });

  it("validates API errors and hello.transferTicket protocol bounds", async () => {
    const manager = await makeDemoManager();
    const alpha = manager.require("alpha");
    const conn = new FakeConnection("alpha-alice");
    join(alpha, conn, "alice");

    await expect(manager.requestParticipantTransfer("alpha", "nobody", "beta")).rejects.toMatchObject({
      code: "participant_not_found",
    });
    await expect(manager.requestParticipantTransfer("alpha", "alice", "alpha")).rejects.toMatchObject({
      code: "same_world",
    });
    await expect(manager.requestParticipantTransfer("alpha", "alice", "missing")).rejects.toMatchObject({
      code: "target_unavailable",
    });
    expect(alpha.server.world.findByOwnerKey("alice")).toBeDefined();
    expect(conn.closed).toBe(false);

    const server = new WorldServer({ game: demoGame, worldId: "solo", logger: silentLogger() });
    expect(() =>
      server.importParticipantTransfer({
        version: 1,
        sourceWorldId: "a",
        targetWorldId: "wrong",
        gameId: "demo",
        participantKey: "alice",
        entity: null,
      }),
    ).toThrow(TransferError);

    expect(
      parseClientMessage(
        JSON.stringify({ type: "hello", protocol: 2, transferTicket: "ticket-value" }),
      ).ok,
    ).toBe(true);
    for (const bad of ["", "x".repeat(257), 5, null, "bad\nticket"]) {
      const result = parseClientMessage(
        JSON.stringify({ type: "hello", protocol: 2, transferTicket: bad }),
      );
      expect(result.ok).toBe(false);
    }
  });
});
