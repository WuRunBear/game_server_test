import { describe, expect, it } from "vitest";
import { silentLogger } from "../src/core/logger.js";
import { defineGame } from "../src/game/definition.js";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";
import { WorldServer, type GameEventNotification } from "../src/server/world-server.js";

function makeGame() {
  return defineGame({
    id: "tap-test",
    components: [],
    systems: [
      (ctx) => {
        if (ctx.tick === 1) ctx.emitAll("broadcast-ping", { n: 1 });
        if (ctx.tick === 2) ctx.emitTo("missing-session", "missing-ping", { n: 2 });
      },
    ],
    commands: {},
  });
}

describe("WorldServer onGameEvent tap", () => {
  it("validates the option and reports broadcast events even with no sessions", () => {
    expect(
      () =>
        new WorldServer({
          game: makeGame(),
          worldId: "tap",
          logger: silentLogger(),
          onGameEvent: "nope" as unknown as (event: GameEventNotification) => void,
        }),
    ).toThrow(/onGameEvent/);

    const seen: GameEventNotification[] = [];
    const server = new WorldServer({
      game: makeGame(),
      worldId: "tap",
      tickRate: 20,
      logger: silentLogger(),
      onGameEvent: (event) => seen.push(event),
    });
    server.step();
    server.step();
    server.step();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      name: "broadcast-ping",
      scope: "broadcast",
      tick: 1,
      payload: { n: 1 },
    });
    expect("sessionId" in seen[0]!).toBe(false);
  });

  it("reports session-scoped emitTo events for existing sessions and isolates hook errors", () => {
    const seen: GameEventNotification[] = [];
    let fail = true;
    const game = defineGame({
      id: "tap-session",
      components: [],
      systems: [
        (ctx) => {
          if (ctx.tick === 1) ctx.emitAll("tick-one", { ok: true });
        },
      ],
      commands: {},
      onJoin(ctx, session) {
        ctx.emitTo(session.sessionId, "welcome", { hello: true });
      },
    });
    const server = new WorldServer({
      game,
      worldId: "tap-session",
      tickRate: 20,
      logger: silentLogger(),
      onGameEvent: (event) => {
        seen.push(event);
        if (fail) throw new Error("boom");
      },
    });
    const conn = { id: "c1", send() {}, close() {} };
    server.attachConnection(conn);
    // Join through the raw hello message path so onJoin's scoped emitTo fires.
    server.handleRawMessage(
      conn,
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: "tap-visitor",
      }),
    );
    expect(seen.some((e) => e.name === "welcome" && e.scope === "session" && e.sessionId !== undefined)).toBe(true);
    fail = false;
    expect(() => server.step()).not.toThrow();
    expect(seen.some((e) => e.name === "tick-one" && e.scope === "broadcast")).toBe(true);
  });
});
