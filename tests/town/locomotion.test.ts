import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldServer } from "../../src/server/world-server.js";
import { PROTOCOL_VERSION } from "../../src/protocol/messages.js";
import {
  DEFAULT_TOWN_SEED,
  RESIDENT_RUN_STEP,
  RESIDENT_STEP,
  SPECIES_DEFS,
  TOWN_DEFAULT_VIEW_RADIUS,
  VISITOR_RUN_STEP,
  VisitorIntent,
  VISITOR_WALK_STEP,
  buildTownContentPayload,
  createTownGame,
  residentTravelGait,
  type AnimalSpecies,
} from "../../games/town/index.js";

class FakeConnection implements ClientConnection {
  readonly id: string;
  readonly sent: string[] = [];
  closed = false;
  constructor(id: string) {
    this.id = id;
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {
    this.closed = true;
  }
  parsed(): Array<Record<string, any>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, any>);
  }
}

function makeServer() {
  const game = createTownGame({
    seed: DEFAULT_TOWN_SEED,
    residentCount: 1,
    wildlifeCount: 0,
    domesticCount: 0,
  });
  return new WorldServer({
    game,
    worldId: "town-locomotion-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
}

function joinVisitor(server: WorldServer, key: string) {
  const conn = new FakeConnection(key);
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: key }),
  );
  server.step();
  const welcome = conn.parsed().find((m) => m.type === "welcome");
  expect(welcome?.entityId).toEqual(expect.any(Number));
  return { conn, eid: welcome!.entityId as number };
}

function sendMove(server: WorldServer, conn: FakeConnection, dx: number, dy: number, run: boolean) {
  server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "command",
      name: "move",
      payload: { dx, dy, ...(run ? { run: true } : {}) },
      requestId: `move-${dx}-${dy}-${run}`,
    }),
  );
}

type GaitContext = Parameters<typeof residentTravelGait>[0];

function gaitContext(overrides: {
  activity?: string;
  goal?: string;
  minute?: number;
  needs?: Partial<Record<"hunger" | "thirst" | "energy" | "social" | "hygiene", number>>;
  shiftStart?: number | null;
  schoolStart?: number | null;
  lunchStart?: number | null;
}): GaitContext {
  const needs = {
    hunger: 80,
    thirst: 80,
    energy: 80,
    social: 80,
    hygiene: 80,
    ...(overrides.needs ?? {}),
  };
  return {
    state: {
      activity: overrides.activity ?? "commuting",
      goal: overrides.goal ?? "leisure",
      placeId: null,
      brain: "bt",
      indoor: false,
    },
    needs,
    routine: {
      shift: overrides.shiftStart === null ? null : { startMin: overrides.shiftStart ?? 480 },
      school: overrides.schoolStart === null ? null : { startMin: overrides.schoolStart ?? 480 },
      lunchStartMin: overrides.lunchStart === null ? null : (overrides.lunchStart ?? 720),
    },
    minute: overrides.minute ?? 400,
  } as unknown as GaitContext;
}

describe("town species locomotion (walk vs run)", () => {
  it("defines species-specific walk/run speeds with running strictly faster everywhere", () => {
    const species = Object.keys(SPECIES_DEFS) as AnimalSpecies[];
    expect(species.length).toBe(11);
    const walkSpeeds = new Set<number>();
    for (const sp of species) {
      const def = SPECIES_DEFS[sp];
      expect(def.walkSpeed, sp).toBeGreaterThan(0);
      expect(def.runSpeed, sp).toBeGreaterThan(def.walkSpeed);
      expect(def.runSpeed / def.walkSpeed, sp).toBeGreaterThan(1.5);
      walkSpeeds.add(Math.round(def.walkSpeed * 1e9));
    }
    // Species are not all clones: at least a handful of distinct gait tiers.
    expect(walkSpeeds.size).toBeGreaterThanOrEqual(6);
    // Ordered expectations: wolves/horses run faster than sheep/chickens.
    expect(SPECIES_DEFS.wolf.walkSpeed).toBeGreaterThan(SPECIES_DEFS.chicken.walkSpeed);
    expect(SPECIES_DEFS.wolf.runSpeed).toBeGreaterThan(SPECIES_DEFS.sheep.runSpeed);
    expect(SPECIES_DEFS.horse.runSpeed).toBeGreaterThan(SPECIES_DEFS.cow.runSpeed);
    expect(SPECIES_DEFS.bird.walkSpeed).toBeGreaterThan(SPECIES_DEFS.cat.walkSpeed);

    const payload = buildTownContentPayload([], [], { wildlife: 0, domestic: 0 });
    const list = payload.animalSpecies as Array<Record<string, unknown>>;
    const wolf = list.find((s) => s.id === "wolf");
    expect(wolf).toBeDefined();
    expect(wolf!.walkSpeed).toBe(SPECIES_DEFS.wolf.walkSpeed);
    expect(wolf!.runSpeed).toBe(SPECIES_DEFS.wolf.runSpeed);
  });

  it("human residents walk by default and run only when urgent/sheltering/late", () => {
    expect(RESIDENT_RUN_STEP).toBeGreaterThan(RESIDENT_STEP);
    expect(residentTravelGait(gaitContext({ activity: "working", minute: 500 }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "leisure", minute: 500 }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "work", minute: 479, shiftStart: 480 }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "work", minute: 480, shiftStart: 480 }))).toBe("run");
    expect(residentTravelGait(gaitContext({ goal: "work", minute: 500, shiftStart: null }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "school", minute: 500, schoolStart: 480 }))).toBe("run");
    expect(residentTravelGait(gaitContext({ goal: "work", minute: 500, schoolStart: 480, shiftStart: null }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "lunch", minute: 720, lunchStart: 720 }))).toBe("run");
    expect(residentTravelGait(gaitContext({ goal: "leisure", minute: 400 }))).toBe("walk");
    expect(residentTravelGait(gaitContext({ goal: "leisure", minute: 400, needs: { hunger: 10 } }))).toBe("run");
    expect(residentTravelGait(gaitContext({ goal: "shelter", minute: 400 }))).toBe("run");
  });

  it("visitors walk without Shift and run with Shift at different speeds", () => {
    expect(VISITOR_RUN_STEP).toBeGreaterThan(VISITOR_WALK_STEP);
    const server = makeServer();
    const { conn, eid } = joinVisitor(server, "gait-visitor");
    const world = server.world;

    const start = world.getTransform(eid)!;
    sendMove(server, conn, 1, 0, false);
    server.step();
    const afterWalk = world.getTransform(eid)!;
    const walkDelta = afterWalk.x - start.x;
    expect(walkDelta).toBeCloseTo(VISITOR_WALK_STEP, 6);

    // Reset sideways by moving back west for the same number of ticks, then run east.
    sendMove(server, conn, 0, 0, false);
    server.step();
    world.updateTransform(eid, { x: start.x, y: start.y, space: "default" });
    sendMove(server, conn, 1, 0, true);
    server.step();
    const afterRun = world.getTransform(eid)!;
    const runDelta = afterRun.x - start.x;
    expect(runDelta).toBeCloseTo(VISITOR_RUN_STEP, 6);
    expect(runDelta / walkDelta).toBeGreaterThan(1.4);
    expect(world.getComponent(eid, VisitorIntent)?.run).toBe(true);

    // Stopping clears the movement, and a plain move flags walking again.
    sendMove(server, conn, 1, 0, false);
    server.step();
    const intent = world.getComponent(eid, VisitorIntent);
    expect(intent?.run).toBeUndefined();
  });
});
