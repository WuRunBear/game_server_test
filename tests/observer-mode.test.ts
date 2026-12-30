import { describe, expect, it } from "vitest";
import { defineComponent } from "../src/core/component.js";
import { silentLogger } from "../src/core/logger.js";
import type { GameContext, GameDefinition, SessionInfo } from "../src/game/definition.js";
import { serializeWorld } from "../src/persistence/snapshot.js";
import {
  PROTOCOL_VERSION,
  parseClientMessage,
  type HelloMessage,
} from "../src/protocol/messages.js";
import type { ClientConnection } from "../src/server/connection.js";
import { WorldServer } from "../src/server/world-server.js";

const PublicValue = defineComponent<number>("PublicValue", { replicated: true });
const OwnerValue = defineComponent<string>("OwnerValue", { replicated: "owner" });
const ALL = [PublicValue, OwnerValue] as const;

type JsonObject = Record<string, any>;

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;

  constructor(id = "conn") {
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

  clear(): void {
    this.sent.length = 0;
  }
}

function send(server: WorldServer, conn: FakeConnection, message: unknown): void {
  server.handleRawMessage(conn, JSON.stringify(message));
}

function hello(
  server: WorldServer,
  conn: FakeConnection,
  extra: Partial<HelloMessage> = {},
): JsonObject {
  server.attachConnection(conn);
  send(server, conn, { type: "hello", protocol: PROTOCOL_VERSION, ...extra });
  const welcome = conn.parsed().find((m) => m.type === "welcome" || m.type === "reject");
  if (welcome === undefined) throw new Error("expected welcome or reject");
  return welcome;
}

function makeGame(options: { bindOnJoin?: boolean } = {}): {
  game: GameDefinition;
  calls: () => number;
} {
  let commandCalls = 0;
  const game: GameDefinition = {
    id: "observer-test",
    components: ALL,
    onJoin(ctx: GameContext, session: SessionInfo) {
      if (session.observer === true) return;
      if (session.entityId !== null || options.bindOnJoin === false) return;
      const eid = ctx.world.createEntity("avatar", { components: [[PublicValue, 1]] });
      ctx.bindEntity(session.sessionId, eid);
    },
    commands: {
      bump(ctx: GameContext) {
        commandCalls += 1;
        ctx.world.setTick(ctx.world.tick);
      },
    },
  };
  return { game, calls: () => commandCalls };
}

function makeServer(
  game = makeGame().game,
  options: { viewRadius?: number } = {},
): WorldServer {
  return new WorldServer({
    game,
    worldId: "observer-world",
    tickRate: 20,
    viewRadius: options.viewRadius ?? 100,
    logger: silentLogger(),
  });
}

function addSpatial(server: WorldServer, x: number, y: number, owner?: string): number {
  const world = server.world;
  const eid = world.createEntity("thing", {
    transform: { x, y, space: "default" },
    components: [
      [PublicValue, 50],
      ...(owner !== undefined ? ([[OwnerValue, "secret"]] as const) : []),
    ],
  });
  if (owner !== undefined) world.setOwnerKey(eid, owner);
  return eid;
}

function lastState(conn: FakeConnection): JsonObject {
  const states = conn.parsed().filter((m) => m.type === "state");
  const state = states[states.length - 1];
  if (state === undefined) throw new Error("expected a state");
  return state;
}

describe("hello.observer protocol validation", () => {
  it("parses observer and camera fields and rejects invalid combinations", () => {
    const ok = parseClientMessage(
      JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        observer: true,
        camera: { x: 12, y: 34 },
      }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({
        type: "hello",
        observer: true,
        camera: { x: 12, y: 34 },
      });
    }
    const bad = [
      { observer: true, participantKey: "alice" },
      { observer: true, transferTicket: "ticket" },
      { camera: { x: 1, y: 2 } },
      { observer: true, camera: { x: 1 } },
      { observer: true, camera: { x: Number.NaN, y: 2 } },
      { observer: true, camera: { x: 1, y: 2, space: "" } },
      { observer: "yes" },
    ];
    for (const extra of bad) {
      const parsed = parseClientMessage(
        JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, ...extra }),
      );
      expect(parsed.ok, JSON.stringify(extra)).toBe(false);
    }
  });
});

describe("WorldServer read-only observer sessions", () => {
  it("joins without creating or binding an entity and sees only public nearby state", () => {
    const server = makeServer();
    const near = addSpatial(server, 5, 5, "alice");
    const far = addSpatial(server, 500, 500);
    const near2 = addSpatial(server, 6, 6, "bob");
    const globalEid = server.world.createEntity("global", {
      components: [[PublicValue, 9]],
    });

    const conn = new FakeConnection("observer");
    const welcome = hello(server, conn, { observer: true });
    expect(welcome).toMatchObject({
      type: "welcome",
      entityId: null,
      protocol: PROTOCOL_VERSION,
    });
    expect(String(welcome.participantKey)).toMatch(/^observer-\d+$/);
    expect(conn.closed).toBe(false);
    expect(server.world.entityCount()).toBe(4);
    server.step();

    const state = lastState(conn);
    expect(state.full).toBe(true);
    const upsert = state.upsert as Record<string, JsonObject>;
    expect(Object.keys(upsert).map(Number).sort((a, b) => a - b)).toEqual(
      [near, near2, globalEid].sort((a, b) => a - b),
    );
    expect(upsert[String(near)]?.components).toEqual({ PublicValue: 50 });
    expect(upsert[String(near2)]?.components).toEqual({ PublicValue: 50 });
    expect(upsert[String(near)]?.components).not.toHaveProperty("OwnerValue");
    expect(upsert[String(far)]).toBeUndefined();
    expect(upsert[String(globalEid)]?.components).toEqual({ PublicValue: 9 });
    expect(server.listSessions()[0]?.observer).toBe(true);
  });

  it("uses hello.camera as the AOI anchor and never exposes owner-only components", () => {
    const server = makeServer();
    const east = addSpatial(server, 120, 0, "alice");
    const west = addSpatial(server, 0, 0, "bob");
    const privateEid = server.world.createEntity("private", {
      ownerKey: "carol",
      transform: { x: 120, y: 0, space: "default" },
      components: [[OwnerValue, "only-carol"]],
    });

    const conn = new FakeConnection("observer-camera");
    const welcome = hello(server, conn, {
      observer: true,
      camera: { x: 120, y: 0, space: "default" },
    });
    expect(welcome.type).toBe("welcome");
    server.step();
    const state = lastState(conn);
    // Spatial entities are visible by position, but owner-only components never are.
    expect(Object.keys(state.upsert).map(Number).sort((a, b) => a - b)).toEqual(
      [east, privateEid].sort((a, b) => a - b),
    );
    expect(state.upsert[String(east)]?.components).toEqual({ PublicValue: 50 });
    expect(state.upsert[String(privateEid)]?.components).toEqual({});
    expect(JSON.stringify(conn.parsed())).not.toContain("only-carol");
    expect(JSON.stringify(conn.parsed())).not.toContain("secret");
    expect(west).toBeGreaterThan(0);
  });

  it("forbids gameplay commands and leaves world state/snapshot unchanged", () => {
    const makeWorld = () => {
      const game = makeGame().game;
      const server = makeServer(game);
      // Deterministic world contents at the same tick for both runs.
      addSpatial(server, 5, 5, "alice");
      server.step();
      return server;
    };
    const control = makeWorld();
    const watched = makeWorld();

    const conn = new FakeConnection("observer");
    hello(watched, conn, { observer: true, deltaComponents: true });
    const before = JSON.stringify(serializeWorld(watched.world, {
      worldId: "observer-world",
      gameId: "observer-test",
      now: 1234,
    }));
    send(watched, conn, { type: "command", name: "bump", requestId: "r1" });
    watched.step();
    control.step();
    const result = conn.parsed().find((m) => m.type === "commandResult");
    expect(result).toMatchObject({ type: "commandResult", ok: false, error: "forbidden" });
    const after = JSON.stringify(serializeWorld(watched.world, {
      worldId: "observer-world",
      gameId: "observer-test",
      now: 1234,
    }));
    expect(after).not.toBe(before); // tick advanced once
    const tickless = (json: string) => json.replace(/"tick":\d+/, '"tick":0');
    expect(tickless(after)).toBe(tickless(before));
    expect(
      JSON.stringify(
        serializeWorld(control.world, {
          worldId: "observer-world",
          gameId: "observer-test",
          now: 1234,
        }),
      ),
    ).toBe(after);

    // Disconnecting the observer leaves no trace in world state.
    watched.detachConnection(conn);
    expect(watched.listSessions()).toHaveLength(0);
    expect(
      JSON.stringify(
        serializeWorld(watched.world, {
          worldId: "observer-world",
          gameId: "observer-test",
          now: 1234,
        }),
      ),
    ).toBe(after);
  });

  it("allows multiple concurrent observers and reuses no participant identity", () => {
    const server = makeServer();
    const a = new FakeConnection("a");
    const b = new FakeConnection("b");
    const wa = hello(server, a, { observer: true });
    const wb = hello(server, b, { observer: true });
    expect(wa.type).toBe("welcome");
    expect(wb.type).toBe("welcome");
    expect(wa.participantKey).not.toBe(wb.participantKey);
    server.step();
    expect(lastState(a).full).toBe(true);
    expect(lastState(b).full).toBe(true);
    expect(server.world.entityCount()).toBe(0);
  });

  it("requires authentication when configured, forces observer role, and rejects entity binding", async () => {
    const { AccountService, createAccountAuthenticator } = await import(
      "../src/server/accounts.js"
    );
    const accounts = await AccountService.open();
    const account = await accounts.createAccount("watcher", ["player", "observer"]);
    const server = new WorldServer({
      game: makeGame().game,
      worldId: "observer-auth",
      tickRate: 20,
      viewRadius: 100,
      logger: silentLogger(),
      authenticate: createAccountAuthenticator(accounts),
    });

    const anon = new FakeConnection("anon");
    expect(hello(server, anon, { observer: true }).type).toBe("reject");

    const authed = new FakeConnection("authed");
    const welcome = hello(server, authed, {
      observer: true,
      token: account.token,
    });
    expect(welcome).toMatchObject({ type: "welcome", entityId: null });
    expect(String(welcome.participantKey)).toMatch(/^observer-\d+$/);
    expect(server.listSessions()[0]?.roles).toEqual(["observer"]);
    expect(server.listSessions()[0]?.observer).toBe(true);
    authed.clear();
    send(server, authed, { type: "command", name: "bump", requestId: "auth-r" });
    expect(authed.parsed().some((m) => m.type === "commandResult" && m.error === "forbidden")).toBe(
      true,
    );
  });

  it("rejects a game onJoin that tries to bind an entity to an observer session", () => {
    const game: GameDefinition = {
      id: "bad-observer-game",
      components: ALL,
      onJoin(ctx: GameContext, session: SessionInfo) {
        if (session.observer === true) {
          const eid = ctx.world.createEntity("avatar", { components: [[PublicValue, 1]] });
          ctx.bindEntity(session.sessionId, eid);
        }
      },
    };
    const server = makeServer(game);
    const conn = new FakeConnection("bad");
    expect(hello(server, conn, { observer: true }).type).toBe("reject");
    expect(server.listSessions()).toHaveLength(0);
  });
});

describe("Town read-only observer", () => {
  it("receives map/content and public town entities without creating a visitor", async () => {
    const { createTownGame, DEFAULT_TOWN_SEED, TOWN_DEFAULT_VIEW_RADIUS } = await import(
      "../games/town/index.js"
    );
    const { VisitorInfo, ResidentInfo } = await import("../games/town/components.js");
    const game = createTownGame({
      seed: DEFAULT_TOWN_SEED,
      residentCount: 1,
      wildlifeCount: 0,
      domesticCount: 0,
    });
    const server = new WorldServer({
      game,
      worldId: "town-observer-test",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      logger: silentLogger(),
    });
    const world = server.world;
    const residentEidsBefore = world.query(ResidentInfo);
    expect(residentEidsBefore.length).toBe(1);
    expect(world.query(VisitorInfo).length).toBe(0);

    const observer = new FakeConnection("town-observer");
    const welcome = hello(server, observer, {
      observer: true,
      camera: { x: 64, y: 64 },
    });
    expect(welcome).toMatchObject({ type: "welcome", entityId: null });
    expect(world.query(VisitorInfo).length).toBe(0);
    server.step();
    const state = lastState(observer);
    expect(state.full).toBe(true);
    const events = (state.events as JsonObject[] | undefined) ?? [];
    expect(events.map((e) => e.name)).toEqual(expect.arrayContaining(["map", "content"]));
    const upsert = state.upsert as Record<string, JsonObject>;
    expect(Object.keys(upsert).length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(upsert)).toContain("TownClock");
    expect(JSON.stringify(upsert)).toContain("ResidentInfo");

    // A normal player still joins and creates exactly one visitor; the
    // observer remains unbound and cannot move.
    const player = new FakeConnection("town-player");
    expect(hello(server, player, { participantKey: "visitor-one" })).toMatchObject({
      type: "welcome",
    });
    expect(world.query(VisitorInfo).length).toBe(1);
    observer.clear();
    send(server, observer, {
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
      requestId: "obs-move",
    });
    expect(observer.parsed().find((m) => m.type === "commandResult")).toMatchObject({
      ok: false,
      error: "forbidden",
    });
    expect(server.listSessions().find((s) => s.participantKey === "visitor-one")?.observer).toBe(
      false,
    );
  });
});
