import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  Emotions,
  FURNITURE_DEFS,
  HOME_TIER_DEFS,
  INTERIOR_DEFS,
  INTERIOR_DEF_LIST,
  ROLE_DEFS,
  ResidentEconomy,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentPreferences,
  ResidentLifecycle,
  ResidentMotion,
  ResidentNeeds,
  ResidentState,
  TOWN_DEFAULT_VIEW_RADIUS,
  TOWN_TICKS_PER_DAY,
  TownClock,
  TownEconomy,
  TownInteriors,
  TownStats,
  VisitorIndoor,
  VisitorInfo,
  advanceTownOffline,
  applyAiDecision,
  auditTownMoney,
  buildObservation,
  chooseDinnerVenue,
  clockForTick,
  cloneEconomy,
  computeHomeComfort,
  conductShopping,
  createTownGame,
  createTownSim,
  generateTownMap,
  hash32,
  hashString,
  homeCapacity,
  homeTierCapacity,
  homeTierDef,
  interiorOccupants,
  interiorServiceUsage,
  hasInteriorServiceCapacity,
  runDailyInteriorsPass,
  summarizeTownInteriors,
  type ResidentInfoComponent,
  type TownInteriorsComponent,
  type TownStatsComponent,
  weatherForTick,
} from "../../games/town/index.js";
import { runTownSim } from "../../scripts/town-sim.js";

const SEED = DEFAULT_TOWN_SEED;
const MAP = generateTownMap(SEED);
const NO_ANIMALS = { wildlifeCount: 0, domesticCount: 0 };

interface AnyMessage {
  type: string;
  [key: string]: any;
}

class FakeConnection implements ClientConnection {
  readonly id: string;
  sent: string[] = [];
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

  messages(): AnyMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as AnyMessage);
  }

  events(): Array<{ name: string; payload?: any }> {
    const out: Array<{ name: string; payload?: any }> = [];
    for (const msg of this.messages()) {
      if (msg.type === "state" && Array.isArray(msg.events)) out.push(...msg.events);
    }
    return out;
  }

  view(): Map<number, any> {
    const view = new Map<number, any>();
    for (const msg of this.messages()) {
      if (msg.type !== "state") continue;
      if (msg.full === true) view.clear();
      for (const [id, entity] of Object.entries(msg.upsert as Record<string, any>)) {
        const num = Number(id);
        const previous = view.get(num);
        view.set(num, {
          ...(previous ?? {}),
          ...entity,
          components: { ...(previous?.components ?? {}), ...(entity.components ?? {}) },
        });
      }
      for (const id of msg.remove as number[]) view.delete(numOrZero(id));
    }
    return view;
  }
}

function numOrZero(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function join(server: WorldServer, conn: FakeConnection, participantKey: string): AnyMessage {
  server.attachConnection(conn);
  server.handleRawMessage(
    conn,
    JSON.stringify({ type: "hello", protocol: 2, participantKey }),
  );
  const welcome = conn.messages().find((m) => m.type === "welcome");
  if (!welcome) throw new Error("no welcome");
  return welcome;
}

function sendCommand(
  server: WorldServer,
  conn: FakeConnection,
  name: string,
  payload?: unknown,
  requestId?: string,
): void {
  server.handleRawMessage(
    conn,
    JSON.stringify({
      type: "command",
      name,
      ...(payload !== undefined ? { payload } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
    }),
  );
}

function makeServer(residents = 12, worldId = "town-interiors") {
  const game = createTownGame({ seed: SEED, residentCount: residents, ...NO_ANIMALS });
  const server = new WorldServer({
    game,
    worldId,
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  const sim = createTownSim(SEED, MAP, { residents, wildlife: 0, domestic: 0 });
  return { server, world, worldEid, sim };
}

function residentEidByIndex(world: any, id: string): number {
  for (const eid of world.query(ResidentInfo) as number[]) {
    if (world.getComponent(eid, ResidentInfo)?.id === id) return eid;
  }
  throw new Error(`resident ${id} not found`);
}

function residentRows(world: any): Array<{ eid: number; info: ResidentInfoComponent }> {
  return (world.query(ResidentInfo) as number[])
    .map((eid) => ({ eid, info: world.getComponent(eid, ResidentInfo) as ResidentInfoComponent }))
    .sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
}

function setResidentState(world: any, eid: number, patch: Record<string, unknown>): void {
  const current = world.getComponent(eid, ResidentState);
  world.setComponent(eid, ResidentState, { ...current, ...patch });
}

function setHome(world: any, eid: number, homeId: string): void {
  const info = world.getComponent(eid, ResidentInfo) as ResidentInfoComponent;
  world.setComponent(eid, ResidentInfo, {
    ...info,
    homeId,
    household: Number(homeId.slice(-2)),
  });
  const family = world.getComponent(eid, ResidentFamily);
  if (family !== undefined) world.setComponent(eid, ResidentFamily, { ...family, homeId });
}

function getInteriors(world: any, worldEid: number): TownInteriorsComponent {
  return world.getComponent(worldEid, TownInteriors)!;
}

function patchInterior(
  world: any,
  worldEid: number,
  id: string,
  patch: Record<string, unknown>,
): void {
  const current = getInteriors(world, worldEid);
  const prev = current.buildings[id]!;
  const next = {
    ...prev,
    ...patch,
    ...(patch.furniture !== undefined
      ? { furniture: { ...(prev.furniture ?? { beds: 0, tables: 0, decor: 0 }), ...(patch.furniture as object) } }
      : {}),
  };
  world.setComponent(worldEid, TownInteriors, {
    ...current,
    buildings: { ...current.buildings, [id]: next },
  });
}

function patchEconomy(
  world: any,
  worldEid: number,
  mutator: (economy: ReturnType<typeof cloneEconomy>) => void,
): void {
  const next = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
  mutator(next);
  world.setComponent(worldEid, TownEconomy, next);
}

/** Adjust a wallet by a conserved transfer against the town treasury (keeps audit conserved). */
function setWallet(world: any, worldEid: number, eid: number, target: number): void {
  const current = world.getComponent(eid, ResidentEconomy) ?? {
    wallet: 0,
    workTicksToday: 0,
    totalEarned: 0,
    totalSpent: 0,
  };
  const delta = target - current.wallet;
  if (delta === 0) return;
  const economy = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
  economy.treasury -= delta;
  world.setComponent(worldEid, TownEconomy, economy);
  world.setComponent(eid, ResidentEconomy, { ...current, wallet: target });
}

function interiorEvents(
  conn: FakeConnection,
  fromIndex = 0,
): Array<{ name: string; payload?: any }> {
  return conn
    .events()
    .slice(fromIndex)
    .filter((event) => event.name === "interior");
}

function eventCount(conn: FakeConnection): number {
  return conn.events().length;
}

describe("town interiors: visitor enter/exit validation and state", () => {
  it("validates proximity/access/hours/capacity, updates indoor state, ignores indoor movement and emits scoped events", () => {
    const { server, world, sim } = makeServer(12);
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;
    const worldEid = world.findByKind("world")[0]!;
    const doorCenter = (id: string) => {
      const b = MAP.buildings.find((row) => row.id === id)!;
      return { x: b.door.x + 0.5, y: b.door.y + 0.5 };
    };
    const moveVisitorTo = (id: string) => {
      const p = doorCenter(id);
      world.updateTransform(aliceEid, { x: p.x, y: p.y, space: "default" });
    };

    // Noon of day 1 (tick 1200 = 12:00); tavern is public 08:00-23:30.
    world.setTick(1199);
    moveVisitorTo("tavern");
    let mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "nope" }, "e1");
    server.step();
    let notices = interiorEvents(alice, mark);
    expect(notices.at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "unknown_building",
    });

    // Too far from the door.
    world.updateTransform(aliceEid, { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5, space: "default" });
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "tavern" });
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "too_far",
    });

    // Private home and staff-only building are rejected even at the door.
    world.setTick(1200);
    moveVisitorTo("home-01");
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "home-01" });
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "private",
    });
    world.setTick(1201);
    moveVisitorTo("guard-post");
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "guard-post" });
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "staff_only",
    });

    // Closed hours: 02:00 (tick 200) at the tavern door.
    world.setTick(199);
    moveVisitorTo("tavern");
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "tavern" });
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "closed",
    });

    // Malformed payload and exit when not inside.
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: 42 });
    sendCommand(server, alice, "exit", {});
    server.step();
    const failures = interiorEvents(alice, mark).map((e) => e.payload);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "enter", ok: false, reason: "invalid_payload" }),
        expect.objectContaining({ action: "exit", ok: false, reason: "not_inside" }),
      ]),
    );

    // Successful enter at noon: 12:00 day 1 -> tick 1200.
    world.setTick(1199);
    moveVisitorTo("tavern");
    const bobMark = eventCount(bob);
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "tavern" }, "enter-1");
    server.step();
    const enterNotice = interiorEvents(alice, mark).at(-1)?.payload;
    expect(enterNotice).toMatchObject({
      action: "enter",
      ok: true,
      buildingId: "tavern",
      interiorId: "tavern",
      type: "tavern",
      occupants: 1,
      capacity: INTERIOR_DEFS.tavern!.capacity,
    });
    // Events are scoped to the acting session (no global spam).
    expect(interiorEvents(bob, bobMark)).toHaveLength(0);
    expect(
      alice.messages().find((m) => m.type === "commandResult" && m.requestId === "enter-1"),
    ).toMatchObject({ ok: true });
    expect(world.getComponent(aliceEid, VisitorIndoor)).toMatchObject({
      buildingId: "tavern",
      enteredTick: 1200,
    });
    expect(world.getComponent(aliceEid, VisitorInfo)).toEqual({ name: "alice" });
    const door = doorCenter("tavern");
    expect(world.getTransform(aliceEid)).toMatchObject({
      x: door.x,
      y: door.y,
      space: "default",
    });
    expect((world.getComponent(worldEid, TownStats) as TownStatsComponent).interiorVisits).toBe(1);

    // State replication: both clients see VisitorIndoor on the visitor entity.
    server.step();
    expect(alice.view().get(aliceEid)?.components.VisitorIndoor).toMatchObject({
      buildingId: "tavern",
    });
    expect(bob.view().get(aliceEid)?.components.VisitorIndoor).toMatchObject({
      buildingId: "tavern",
    });

    // Movement commands while indoors are ignored and do not move the visitor.
    const beforeIndoor = world.getTransform(aliceEid)!;
    sendCommand(server, alice, "move", { dx: 1, dy: 0 });
    server.step();
    server.step();
    expect(world.getTransform(aliceEid)).toEqual(beforeIndoor);
    // Re-enter rejected.
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "tavern" });
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "already_inside",
    });

    // Exit returns to the door tile and restores outdoor movement.
    mark = eventCount(alice);
    sendCommand(server, alice, "exit", {});
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "exit",
      ok: true,
      buildingId: "tavern",
    });
    expect(world.hasComponent(aliceEid, VisitorIndoor)).toBe(false);
    expect(world.getTransform(aliceEid)).toMatchObject({ x: door.x, y: door.y });
    sendCommand(server, alice, "move", { dx: 0, dy: 1 });
    for (let i = 0; i < 4; i += 1) server.step();
    expect(world.getTransform(aliceEid)!.y).toBeGreaterThan(door.y + 0.2);

    // Capacity: 12 residents occupying the bakery (capacity 10) still work/sleep
    // gracefully, but the 13th occupant (visitor) is rejected as full.
    world.setTick(1199);
    const bakeryDoor = doorCenter("bakery");
    world.updateTransform(aliceEid, { x: bakeryDoor.x, y: bakeryDoor.y, space: "default" });
    for (const row of residentRows(world)) {
      setResidentState(world, row.eid, {
        activity: "eating",
        goal: "lunch",
        placeId: "bakery",
        indoor: true,
      });
    }
    expect(interiorOccupants(world, "bakery").residentIds).toHaveLength(12);
    world.updateTransform(aliceEid, { x: bakeryDoor.x, y: bakeryDoor.y, space: "default" });
    mark = eventCount(alice);
    sendCommand(server, alice, "enter", { buildingId: "bakery" });
    // Command validation runs before systems, so it sees all 12 resident occupants.
    server.step();
    expect(interiorEvents(alice, mark).at(-1)?.payload).toMatchObject({
      action: "enter",
      ok: false,
      reason: "full",
    });
    // Residents are never blocked by public capacity overflow.
    const stillAtBakery = residentRows(world).filter(
      (row) => world.getComponent(row.eid, ResidentState)?.placeId === "bakery",
    );
    expect(stillAtBakery.length).toBeGreaterThan(0);
    void sim;
  });

  it("derives resident indoor occupancy and public service usage (seats/beds/desks/counters)", () => {
    const { world, worldEid } = makeServer(18);
    const rows = residentRows(world);
    const nonDoctor = rows.find((row, index) => index >= 4 && row.info.role !== "doctor")!;
    setResidentState(world, rows[0]!.eid, { activity: "eating", goal: "dinner", placeId: "tavern", indoor: true });
    setResidentState(world, rows[1]!.eid, { activity: "socializing", goal: "socialize", placeId: "tavern", indoor: true });
    setResidentState(world, nonDoctor.eid, { activity: "resting", goal: "rest", placeId: "clinic", indoor: true });
    setResidentState(world, rows[2]!.eid, { activity: "studying", goal: "school", placeId: "school", indoor: true });
    setResidentState(world, rows[3]!.eid, { activity: "shopping", goal: "shop", placeId: "shop", indoor: true });

    expect(interiorOccupants(world, "tavern").residentIds).toEqual(
      [rows[0]!.info.id, rows[1]!.info.id].sort(),
    );
    expect(interiorOccupants(world, "tavern").visitorEntityIds).toEqual([]);
    const tavernUsage = interiorServiceUsage(world, "tavern");
    expect(tavernUsage.occupants).toBe(2);
    expect(tavernUsage.services.seats).toBe(2);
    expect(interiorServiceUsage(world, "clinic").services.beds).toBe(1);
    expect(interiorServiceUsage(world, "school").services.desks).toBe(1);
    expect(interiorServiceUsage(world, "shop").services.counters).toBe(1);

    // Service capacity checks: clinic beds 3, bakery counters 4.
    expect(hasInteriorServiceCapacity(world, "clinic", "beds", 2)).toBe(true);
    expect(hasInteriorServiceCapacity(world, "clinic", "beds", 3)).toBe(false);
    const summary = summarizeTownInteriors(world)!;
    expect(summary.buildings).toBe(INTERIOR_DEF_LIST.length);
    expect(summary.buildings).toBe(33);
    expect(summary.homes).toBe(18);
    expect(summary.publicBuildings).toBe(15);
    // Founders start asleep at home (13), plus the 5 public-interior occupants.
    expect(summary.residentsInPublic).toBe(5);
    expect(summary.residentsAtHome).toBe(13);
    expect(summary.residentsIndoor).toBe(18);
    expect(summary.serviceUsage.tavernSeatCapacity).toBe(14);
    expect(summary.serviceUsage.tavernSeats).toBe(2);
    expect(summary.serviceUsage.clinicBeds).toBe(1);
    expect(summary.serviceUsage.schoolDesks).toBe(1);
    expect(summary.serviceUsage.shopCounters).toBe(1);

    // Residents overflow home capacity gracefully (no state blocking).
    const homeRows = rows.slice(0, 6);
    for (const row of homeRows) {
      setHome(world, row.eid, "home-01");
      setResidentState(world, row.eid, {
        activity: "sleeping",
        goal: "sleep",
        placeId: "home-01",
        indoor: true,
      });
    }
    const overflow = summarizeTownInteriors(world)!;
    expect(overflow.overcrowdedHomes).toBeGreaterThanOrEqual(1);
    expect(interiorOccupants(world, "home-01").residentIds).toHaveLength(6);
    expect(homeCapacity(world, "home-01")).toBe(4);
  });
});

describe("town interiors: home comfort effects", () => {
  it("boosts sleep energy/hygiene recovery and joy with higher home comfort", () => {
    const setup = (comfortHigh: boolean) => {
      const { server, world, worldEid } = makeServer(12);
      server.step();
      const eid = residentEidByIndex(world, "r01");
      const highFurniture = { beds: 3, tables: 2, decor: 4 };
      const lowFurniture = { beds: 0, tables: 0, decor: 0 };
      const comfort = comfortHigh
        ? computeHomeComfort(3, 100, 100, highFurniture, 3)
        : computeHomeComfort(1, 10, 10, lowFurniture, 3);
      patchInterior(world, worldEid, "home-01", {
        tier: comfortHigh ? 3 : 1,
        cleanliness: comfortHigh ? 100 : 10,
        condition: comfortHigh ? 100 : 10,
        comfort,
        furniture: comfortHigh ? highFurniture : lowFurniture,
      });
      setResidentState(world, eid, {
        activity: "sleeping",
        goal: "sleep",
        placeId: "home-01",
        indoor: true,
        brain: "bt",
      });
      world.setComponent(eid, ResidentNeeds, {
        hunger: 80,
        thirst: 80,
        energy: 40,
        social: 70,
        hygiene: 50,
      });
      for (const other of world.query(ResidentInfo)) {
        if (other === eid) continue;
        // Keep peers asleep at their own homes so only r01's interior differs.
        const info = world.getComponent(other, ResidentInfo)!;
        setResidentState(world, other, {
          activity: "sleeping",
          goal: "sleep",
          placeId: info.homeId,
          indoor: true,
        });
      }
      world.setTick(0);
      return { server, world, eid };
    };
    const high = setup(true);
    const low = setup(false);
    // 200 ticks from midnight stay inside the sleep window.
    for (let i = 0; i < 200; i += 1) {
      high.server.step();
      low.server.step();
    }
    const highNeeds = high.world.getComponent(high.eid, ResidentNeeds)!;
    const lowNeeds = low.world.getComponent(low.eid, ResidentNeeds)!;
    expect(highNeeds.energy).toBeGreaterThan(lowNeeds.energy + 2);
    expect(highNeeds.hygiene).toBeGreaterThanOrEqual(lowNeeds.hygiene);
    const highJoy = high.world.getComponent(high.eid, Emotions)!.joy;
    const lowJoy = low.world.getComponent(low.eid, Emotions)!.joy;
    expect(highJoy).toBeGreaterThanOrEqual(lowJoy);
    // Comfort formula sanity: tier/furniture monotonic, crowding penalized.
    const highFurniture = { beds: 3, tables: 2, decor: 4 };
    const lowFurniture = { beds: 0, tables: 0, decor: 0 };
    expect(computeHomeComfort(3, 100, 100, highFurniture, 3)).toBeGreaterThan(
      computeHomeComfort(1, 10, 10, lowFurniture, 3),
    );
    expect(computeHomeComfort(1, 80, 80, { beds: 2, tables: 1, decor: 0 }, 5)).toBeLessThan(
      computeHomeComfort(1, 80, 80, { beds: 2, tables: 1, decor: 0 }, 3),
    );
    expect(homeTierCapacity(1)).toBe(4);
    expect(homeTierCapacity(2)).toBe(6);
    expect(homeTierCapacity(3)).toBe(8);
    expect(homeTierDef(2).capacity).toBe(6);
    expect(HOME_TIER_DEFS[2]!.capacity).toBe(8);
  });

  it("clinic recovery adds rest energy and dirty public interiors raise disgust", () => {
    // Freeze behavior with a transient busy window so needs/emotions evolve.
    const build = (placeId: string, cleanliness: number) => {
      const { server, world, worldEid } = makeServer(12);
      world.setTick(1199);
      server.step();
      const eid = residentEidByIndex(world, "r01");
      patchInterior(world, worldEid, placeId, {
        cleanliness,
        condition: 90,
        comfort: cleanliness > 50 ? 80 : 30,
      });
      setResidentState(world, eid, {
        activity: "resting",
        goal: "rest",
        placeId,
        indoor: true,
        brain: "bt",
      });
      world.setComponent(eid, ResidentNeeds, {
        hunger: 80,
        thirst: 80,
        energy: 40,
        social: 70,
        hygiene: 60,
      });
      world.setComponent(eid, Emotions, {
        fear: 5,
        joy: 50,
        anger: 5,
        sadness: 5,
        disgust: 40,
      });
      let motion = world.getComponent(eid, ResidentMotion);
      if (motion === undefined) {
        world.setComponent(eid, ResidentMotion, {
          wakeOffset: 0,
          bedOffset: 0,
          shiftOffset: 0,
          path: [],
          pathPos: 0,
          destTile: null,
          destKey: null,
          busyUntilTick: world.tick + 100,
          busyAction: "resting",
          accHunger: 0,
          accThirst: 0,
          accEnergy: 0,
          accSocial: 0,
          accHygiene: 0,
          lastBreakfastDay: 0,
          lastLunchDay: 0,
          lastDinnerDay: 0,
          lastShopDay: 0,
          lastRestTick: -10000,
          lastSocialEventTick: -10000,
          lastShelterEventTick: -10000,
          lastWashDay: 0,
          emotionAcc: { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 },
          aiAppliedKey: null,
          skillAcc: {},
          economyWorkAcc: 0,
        });
        motion = world.getComponent(eid, ResidentMotion);
      }
      (motion as any).busyUntilTick = world.tick + 100;
      (motion as any).busyAction = "resting";
      return { server, world, eid };
    };
    const clinic = build("clinic", 90);
    const library = build("library", 90);
    for (let i = 0; i < 40; i += 1) {
      clinic.server.step();
      library.server.step();
    }
    const clinicEnergy = clinic.world.getComponent(clinic.eid, ResidentNeeds)!.energy;
    const libraryEnergy = library.world.getComponent(library.eid, ResidentNeeds)!.energy;
    expect(clinicEnergy).toBeGreaterThan(libraryEnergy + 1);

    const dirty = build("tavern", 10);
    const clean = build("tavern", 95);
    for (let i = 0; i < 100; i += 1) {
      dirty.server.step();
      clean.server.step();
    }
    expect(dirty.world.getComponent(dirty.eid, Emotions)!.disgust).toBeGreaterThan(
      clean.world.getComponent(clean.eid, Emotions)!.disgust,
    );
  });

  it("falls back to a home meal when the tavern has no free seat (service capacity gate)", () => {
    const { server, world } = makeServer(18);
    server.step();
    const rows = residentRows(world);
    // Farmer: finished shift by ~17:10, free for dinner; choose a clear day
    // where the deterministic dinner roll selects the tavern.
    const target = rows.find((row) => row.info.role === "farmer")!;
    const prefs = world.getComponent(target.eid, ResidentPreferences)!;
    const targetMotion = world.getComponent(target.eid, ResidentMotion)!;
    const dinnerStartMin = ROLE_DEFS[target.info.role].dinnerStartMin + (targetMotion.wakeOffset % 11);
    const dinnerMinute = Math.max(0, Math.min(1439, dinnerStartMin + 20));
    let dinnerDay = 0;
    let dinnerTick = 0;
    for (let day = 1; day <= 60; day += 1) {
      const roll = hash32(SEED, hashString(target.info.id), day, 431) / 4294967296;
      const venue = chooseDinnerVenue(prefs, ROLE_DEFS[target.info.role], roll);
      const tick =
        (day - 1) * TOWN_TICKS_PER_DAY + Math.floor((dinnerMinute * TOWN_TICKS_PER_DAY) / 1440);
      if (venue === "tavern" && weatherForTick(tick, SEED) === "clear") {
        dinnerDay = day;
        dinnerTick = tick;
        break;
      }
    }
    expect(dinnerDay).toBeGreaterThan(0);
    // Fill all 14 tavern seats with busy diners (transient busy keeps states).
    for (const row of rows.filter((r) => r.eid !== target.eid).slice(0, 14)) {
      setResidentState(world, row.eid, {
        activity: "eating",
        goal: "dinner",
        placeId: "tavern",
        indoor: true,
      });
      const motion = world.getComponent(row.eid, ResidentMotion)!;
      motion.busyUntilTick = dinnerTick + 100;
      motion.busyAction = "eating";
    }
    expect(hasInteriorServiceCapacity(world, "tavern", "seats", 1)).toBe(false);
    const homeId = target.info.homeId;
    world.setTick(dinnerTick - 1);
    setResidentState(world, target.eid, {
      activity: "leisure",
      goal: "leisure",
      placeId: homeId,
      indoor: true,
      brain: "bt",
    });
    world.setComponent(target.eid, ResidentNeeds, {
      hunger: 70,
      thirst: 70,
      energy: 85,
      social: 85,
      hygiene: 85,
    });
    world.setComponent(target.eid, Emotions, {
      fear: 5,
      joy: 55,
      anger: 5,
      sadness: 5,
      disgust: 5,
    });
    targetMotion.busyUntilTick = 0;
    targetMotion.busyAction = null;
    targetMotion.destKey = null;
    targetMotion.lastDinnerDay = 0;
    server.step();
    const state = world.getComponent(target.eid, ResidentState)!;
    expect(state.placeId).toBe(homeId);
    expect(state.activity).toBe("eating");
    expect(state.goal).toBe("dinner");
  });
});

describe("town interiors: housing economy, furniture, repairs and conservation", () => {
  it("upgrades homes and buys furniture with conserved coin/goods transfers and bounded stats", () => {
    const { world, worldEid, sim } = makeServer(12);
    const rows = residentRows(world);
    const members = rows.slice(0, 3);
    for (const row of members) setHome(world, row.eid, "home-01");
    setWallet(world, worldEid, members[0]!.eid, 50);
    for (const row of rows.slice(3)) setWallet(world, worldEid, row.eid, 0);
    patchInterior(world, worldEid, "home-01", {
      tier: 1,
      cleanliness: 80,
      condition: 80,
      furniture: { beds: 2, tables: 1, decor: 0 },
    });
    patchInterior(world, worldEid, "home-01", {
      comfort: computeHomeComfort(1, 80, 80, { beds: 2, tables: 1, decor: 0 }, 3),
    });
    patchEconomy(world, worldEid, (eco) => {
      eco.prices.timber = 2;
      eco.prices.furniture = 8;
      eco.prices.cloth = 3;
      eco.market.stock.timber = 10;
      eco.market.stock.furniture = 2;
      eco.workplaces.shop!.stock.furniture = 0;
    });
    const auditBefore = auditTownMoney(world)!;
    const statsBefore = world.getComponent(worldEid, TownStats)! as TownStatsComponent;
    const w0Before = world.getComponent(members[0]!.eid, ResidentEconomy)!.wallet;
    const treasuryBefore = world.getComponent(worldEid, TownEconomy)!.treasury;
    const carpentryBefore = world.getComponent(worldEid, TownEconomy)!.workplaces.carpentry!.cash;
    const marketCashBefore = world.getComponent(worldEid, TownEconomy)!.market.cash;

    const summary = runDailyInteriorsPass(world, sim, 2);
    expect(summary).toMatchObject({
      day: 2,
      cleanings: 1,
      repairs: 0,
      upgrades: 1,
      furnitureBought: 1,
    });
    const state = getInteriors(world, worldEid).buildings["home-01"]!;
    expect(state.tier).toBe(2);
    expect(state.cleanliness).toBeGreaterThan(80); // cleaned after decay
    expect(state.furniture).toEqual({ beds: 3, tables: 1, decor: 0 });
    expect(state.comfort).toBe(
      computeHomeComfort(2, state.cleanliness, state.condition, state.furniture!, 3),
    );
    // Upgrade cost = 8 coins + 1 timber * market price 2 = 10; furniture = 8.
    const expectedSpent = (homeTierDef(2).upgradeCoins + 2) + 8;
    expect(world.getComponent(members[0]!.eid, ResidentEconomy)!.wallet).toBe(
      w0Before - expectedSpent,
    );
    const economyAfter = world.getComponent(worldEid, TownEconomy)!;
    expect(economyAfter.market.stock.timber).toBe(9);
    expect(economyAfter.market.stock.furniture).toBe(1);
    const laborPart = Math.round(homeTierDef(2).upgradeCoins * 0.7);
    const permitPart = homeTierDef(2).upgradeCoins - laborPart;
    expect(economyAfter.treasury).toBe(treasuryBefore + permitPart);
    expect(economyAfter.workplaces.carpentry!.cash).toBe(carpentryBefore + laborPart);
    expect(economyAfter.market.cash).toBe(marketCashBefore + 2 + 8);
    const statsAfter = world.getComponent(worldEid, TownStats)! as TownStatsComponent;
    expect(statsAfter.homeUpgrades - statsBefore.homeUpgrades).toBe(1);
    expect(statsAfter.furnitureBought - statsBefore.furnitureBought).toBe(1);
    expect(statsAfter.purchases - statsBefore.purchases).toBe(1);
    expect(statsAfter.retailSpent - statsBefore.retailSpent).toBe(8);
    expect(statsAfter.homeCleanings - statsBefore.homeCleanings).toBe(1);
    expect(statsAfter.moneySupply).toBe(auditTownMoney(world)!.townMoney);
    const auditAfter = auditTownMoney(world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
    expect(auditAfter.total).toBe(economyAfter.initialMoney);

    // Second day: tier 2 wants a second table; buy from remaining market furniture.
    const summary2 = runDailyInteriorsPass(world, sim, 3);
    expect(summary2.furnitureBought).toBe(1);
    expect(summary2.upgrades).toBe(0);
    expect(getInteriors(world, worldEid).buildings["home-01"]!.furniture).toEqual({
      beds: 3,
      tables: 2,
      decor: 0,
    });
    expect(auditTownMoney(world)!.conserved).toBe(true);

    // Insufficient savings: overcrowded home does not upgrade or go negative.
    const rows2 = residentRows(world);
    setHome(world, rows2[0]!.eid, "home-02");
    setHome(world, rows2[1]!.eid, "home-02");
    setHome(world, rows2[2]!.eid, "home-02");
    setWallet(world, worldEid, rows2[0]!.eid, 1);
    setWallet(world, worldEid, rows2[1]!.eid, 1);
    setWallet(world, worldEid, rows2[2]!.eid, 1);
    patchInterior(world, worldEid, "home-02", { tier: 1 });
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.timber = 10;
    });
    const beforePoor = auditTownMoney(world)!;
    const poorSummary = runDailyInteriorsPass(world, sim, 4);
    expect(poorSummary.upgrades).toBe(0);
    expect(getInteriors(world, worldEid).buildings["home-02"]!.tier).toBe(1);
    expect(world.getComponent(rows2[0]!.eid, ResidentEconomy)!.wallet).toBe(1);
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(auditTownMoney(world)!.total).toBe(beforePoor.total);
  });

  it("decays/cleans/repairs homes, maintains staffed public interiors, and routes shopping furniture into home state", () => {
    const { world, worldEid, sim } = makeServer(12);
    const rows = residentRows(world);
    const members = rows.slice(0, 3);
    for (const row of members) setHome(world, row.eid, "home-01");
    setWallet(world, worldEid, members[0]!.eid, 50);
    for (const row of rows.slice(3)) setWallet(world, worldEid, row.eid, 0);
    patchInterior(world, worldEid, "home-01", {
      tier: 3,
      cleanliness: 95,
      condition: 60,
      furniture: { beds: 3, tables: 2, decor: 4 },
    });
    patchInterior(world, worldEid, "carpentry", {
      cleanliness: 60,
      condition: 90,
      comfort: 70,
    });
    patchInterior(world, worldEid, "clinic", {
      cleanliness: 60,
      condition: 90,
      comfort: 70,
    });
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.timber = 20;
      eco.market.stock.furniture = 0;
      eco.prices.furniture = 8;
      eco.workplaces.shop!.stock.furniture = 1;
      eco.households["home-01"] = {
        stock: { bread: 100, vegetables: 100, eggs: 100, milk: 100 },
      };
    });
    const auditBefore = auditTownMoney(world)!;
    const walletBefore = world.getComponent(members[0]!.eid, ResidentEconomy)!.wallet;
    const carpentryCashBefore = world.getComponent(worldEid, TownEconomy)!.workplaces.carpentry!.cash;
    const statsBefore = world.getComponent(worldEid, TownStats)! as TownStatsComponent;

    const summary = runDailyInteriorsPass(world, sim, 2);
    expect(summary.repairs).toBe(1);
    expect(summary.publicCleanings).toBeGreaterThanOrEqual(1);
    const home = getInteriors(world, worldEid).buildings["home-01"]!;
    expect(home.condition).toBe(71); // 60 - 1 + 12
    expect(home.lastRepairDay).toBe(2);
    expect(home.tier).toBe(3);
    expect(home.furniture).toEqual({ beds: 3, tables: 2, decor: 4 });
    // Repair cost paid to carpentry, conserved.
    expect(world.getComponent(members[0]!.eid, ResidentEconomy)!.wallet).toBe(walletBefore - 3);
    expect(
      world.getComponent(worldEid, TownEconomy)!.workplaces.carpentry!.cash,
    ).toBe(carpentryCashBefore + 3);
    expect(
      (world.getComponent(worldEid, TownStats)! as TownStatsComponent).homeRepairs -
        statsBefore.homeRepairs,
    ).toBe(1);
    // Staffed carpentry cleaned toward 68; unstaffed clinic only decayed to 59.
    expect(getInteriors(world, worldEid).buildings.carpentry!.cleanliness).toBe(68);
    expect(getInteriors(world, worldEid).buildings.clinic!.cleanliness).toBe(59);
    expect(getInteriors(world, worldEid).buildings.carpentry!.comfort).toBe(
      Math.round(68 * 0.5 + (90 - 1) * 0.3 + 10),
    );
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(auditTownMoney(world)!.total).toBe(auditBefore.total);

    // Random furniture shopping routes the good into the household home state.
    const buyer = members[0]!;
    const info = world.getComponent(buyer.eid, ResidentInfo)! as ResidentInfoComponent;
    setWallet(world, worldEid, buyer.eid, 50);
    patchInterior(world, worldEid, "home-01", {
      tier: 1,
      furniture: { beds: 1, tables: 1, decor: 0 },
    });
    const furnitureBefore = getInteriors(world, worldEid).buildings["home-01"]!.furniture!;
    const statsBeforeBuy = world.getComponent(worldEid, TownStats)! as TownStatsComponent;
    const economyBeforeBuy = auditTownMoney(world)!;
    let buyDay = 1;
    while (buyDay < 60 && hash32(hashString(info.id), buyDay, 0xf00d) % 100 >= 18) {
      buyDay += 1;
    }
    expect(buyDay).toBeLessThan(60);
    const outcome = conductShopping(world, sim, buyer.eid, info, "shop", buyDay);
    expect(outcome.major).toBe("furniture");
    expect(outcome.totalSpent).toBeGreaterThan(0);
    const furnitureAfter = getInteriors(world, worldEid).buildings["home-01"]!.furniture!;
    expect(furnitureAfter.beds + furnitureAfter.tables + furnitureAfter.decor).toBe(
      furnitureBefore.beds + furnitureBefore.tables + furnitureBefore.decor + 1,
    );
    expect(
      (world.getComponent(worldEid, TownStats)! as TownStatsComponent).furnitureBought -
        statsBeforeBuy.furnitureBought,
    ).toBe(1);
    expect(auditTownMoney(world)!.conserved).toBe(true);
    expect(auditTownMoney(world)!.total).toBe(economyBeforeBuy.total);
    void FURNITURE_DEFS;
  });
});

describe("town interiors: housing capacity, lifecycle and inheritance", () => {
  function setupCourtshipCase(upgradeHome01: boolean) {
    const { server, world, worldEid } = makeServer(12);
    const rows = residentRows(world);
    const adults = rows.filter((row) => {
      const life = world.getComponent(row.eid, ResidentLifecycle)!;
      return life.lifeStage === "adult";
    });
    const female = adults.find((row) => world.getComponent(row.eid, ResidentLifecycle)!.sex === "female")!;
    // Pick a male with a larger id so home-01 keeps priority when both homes fit.
    const male = adults.find(
      (row) =>
        world.getComponent(row.eid, ResidentLifecycle)!.sex === "male" &&
        row.info.id > female.info.id,
    ) ?? adults.find((row) => world.getComponent(row.eid, ResidentLifecycle)!.sex === "male")!;
    const others = rows.filter((row) => row.eid !== female.eid && row.eid !== male.eid).slice(0, 3);
    setHome(world, female.eid, "home-01");
    for (const row of others) setHome(world, row.eid, "home-01");
    setHome(world, male.eid, "home-02");
    if (upgradeHome01) patchInterior(world, worldEid, "home-01", { tier: 2 });
    for (const row of [female, male]) {
      const fam = world.getComponent(row.eid, ResidentFamily)!;
      world.setComponent(row.eid, ResidentFamily, {
        ...fam,
        spouseId: null,
        marriageTick: null,
        widowed: false,
        courtshipPartnerId: row.eid === female.eid ? male.info.id : female.info.id,
        courtshipStartTick: -100000,
      });
    }
    // Day 2 06:00 lifecycle processing.
    world.setTick(TOWN_TICKS_PER_DAY + 599);
    server.step();
    return { world, worldEid, female, male };
  }

  it("respects tier capacities for marriage destinations and birth room, keeping home state", () => {
    // Tier 1 home-01 (capacity 4) is full -> marriage moves both to home-02.
    const full = setupCourtshipCase(false);
    expect(full.world.getComponent(full.worldEid, TownStats)!.marriages).toBeGreaterThanOrEqual(1);
    expect(full.world.getComponent(full.female.eid, ResidentInfo)!.homeId).toBe("home-02");
    expect(full.world.getComponent(full.male.eid, ResidentInfo)!.homeId).toBe("home-02");
    // Tier 2 home-01 (capacity 6) has room for the 5th person -> couple stays home-01.
    const upgraded = setupCourtshipCase(true);
    expect(upgraded.world.getComponent(upgraded.female.eid, ResidentInfo)!.homeId).toBe("home-01");
    expect(upgraded.world.getComponent(upgraded.male.eid, ResidentInfo)!.homeId).toBe("home-01");

    // Birth room follows tier capacity; deferred pregnancy resumes after upgrade.
    const { server, world, worldEid } = makeServer(12);
    const rows = residentRows(world);
    const adults = rows.filter((row) => world.getComponent(row.eid, ResidentLifecycle)!.lifeStage === "adult");
    const mother = adults.find((row) => world.getComponent(row.eid, ResidentLifecycle)!.sex === "female")!;
    const father = adults.find(
      (row) =>
        world.getComponent(row.eid, ResidentLifecycle)!.sex === "male" &&
        row.eid !== mother.eid,
    )!;
    const fillers = rows
      .filter((row) => row.eid !== mother.eid && row.eid !== father.eid)
      .slice(0, 2);
    setHome(world, mother.eid, "home-01");
    setHome(world, father.eid, "home-01");
    for (const row of fillers) setHome(world, row.eid, "home-01"); // occupancy 4 = tier 1 capacity
    const famM = world.getComponent(mother.eid, ResidentFamily)!;
    const famF = world.getComponent(father.eid, ResidentFamily)!;
    world.setComponent(mother.eid, ResidentFamily, {
      ...famM,
      spouseId: father.info.id,
      homeId: "home-01",
    });
    world.setComponent(father.eid, ResidentFamily, {
      ...famF,
      spouseId: mother.info.id,
      homeId: "home-01",
    });
    const due = world.tick + 5;
    const nextNumberBefore = (() => {
      const ids = residentRows(world).map((row) => Number(row.info.id.replace(/^r/, "")));
      return Math.max(...ids) + 1;
    })();
    world.setComponent(mother.eid, ResidentLifecycle, {
      ...world.getComponent(mother.eid, ResidentLifecycle)!,
      pregnancy: {
        dueTick: due,
        conceivedTick: world.tick,
        fatherId: father.info.id,
        fatherEntityId: father.eid,
        fatherName: father.info.name,
        fatherGenome: JSON.parse(JSON.stringify(world.getComponent(father.eid, ResidentGenome))),
        litterSize: 1,
      },
    });
    patchInterior(world, worldEid, "home-01", {
      tier: 1,
      cleanliness: 90,
      condition: 90,
      furniture: { beds: 2, tables: 1, decor: 1 },
    });
    const statsBefore = world.getComponent(worldEid, TownStats)! as TownStatsComponent;
    world.setTick(due - 1);
    server.step();
    expect(world.getComponent(worldEid, TownStats)!.residentBirths).toBe(statsBefore.residentBirths);
    const deferred = world.getComponent(mother.eid, ResidentLifecycle)!.pregnancy!;
    expect(deferred.dueTick).toBeGreaterThan(world.tick);
    // Upgrade the home (state must persist through birth) -> room appears.
    patchInterior(world, worldEid, "home-01", {
      tier: 2,
      furniture: { beds: 3, tables: 2, decor: 2 },
    });
    world.setTick(deferred.dueTick - 1);
    server.step();
    const statsAfter = world.getComponent(worldEid, TownStats)! as TownStatsComponent;
    expect(statsAfter.residentBirths).toBe(statsBefore.residentBirths + 1);
    const newborn = residentRows(world).find(
      (row) =>
        row.info.id !== mother.info.id &&
        Number(row.info.id.replace(/^r/, "")) >= nextNumberBefore,
    );
    expect(newborn?.info.homeId).toBe("home-01");
    const home = getInteriors(world, worldEid).buildings["home-01"]!;
    expect(home.tier).toBe(2);
    expect(home.furniture).toEqual({ beds: 3, tables: 2, decor: 2 });
    expect(auditTownMoney(world)!.conserved).toBe(true);

    // Death/inheritance leaves the home's persisted state intact.
    patchInterior(world, worldEid, "home-12", {
      tier: 3,
      cleanliness: 88,
      condition: 91,
      furniture: { beds: 4, tables: 2, decor: 3 },
    });
    const stateBefore = JSON.parse(
      JSON.stringify(getInteriors(world, worldEid).buildings["home-12"]),
    );
    const doomed = rows.find((row) => row.info.homeId === "home-12") ?? rows[rows.length - 1]!;
    world.setComponent(doomed.eid, ResidentLifecycle, {
      ...world.getComponent(doomed.eid, ResidentLifecycle)!,
      ageTicks: world.getComponent(doomed.eid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    // Skip the daily interiors pass for this tick so only lifecycle/inheritance
    // runs; the persisted home state must survive death untouched.
    const interiorsNow = getInteriors(world, worldEid);
    world.setComponent(worldEid, TownInteriors, { ...interiorsNow, lastDailyDay: 3 });
    const deathsBefore = world.getComponent(worldEid, TownStats)!.residentDeaths;
    world.setTick(TOWN_TICKS_PER_DAY * 2 + 599);
    server.step();
    expect(world.getComponent(worldEid, TownStats)!.residentDeaths).toBe(deathsBefore + 1);
    expect(world.hasEntity(doomed.eid)).toBe(false);
    expect(getInteriors(world, worldEid).buildings["home-12"]).toEqual(stateBefore);
    expect(auditTownMoney(world)!.conserved).toBe(true);
  });
});

describe("town interiors: snapshots, determinism, AI, offline and 30-day lab", () => {
  it("snapshots/restores visitors inside buildings and home state; resumes deterministically", () => {
    const first = makeServer(12, "town-interior-restore");
    const alice = new FakeConnection("alice-conn");
    const welcome = join(first.server, alice, "alice");
    const aliceEid = welcome.entityId as number;
    first.world.setTick(1199);
    first.server.step(); // noon day 1
    const tavern = MAP.buildings.find((b) => b.id === "tavern")!;
    first.world.updateTransform(aliceEid, {
      x: tavern.door.x + 0.5,
      y: tavern.door.y + 0.5,
      space: "default",
    });
    sendCommand(first.server, alice, "enter", { buildingId: "tavern" });
    first.server.step();
    const worldEid = first.world.findByKind("world")[0]!;
    patchInterior(first.world, worldEid, "home-01", {
      tier: 2,
      cleanliness: 77,
      condition: 81,
      furniture: { beds: 3, tables: 2, decor: 1 },
    });
    patchInterior(first.world, worldEid, "home-01", {
      comfort: computeHomeComfort(2, 77, 81, { beds: 3, tables: 2, decor: 1 }, 3),
      lastUpgradeDay: 2,
    });
    const snapshot = serializeWorld(first.world, {
      worldId: "town-interior-restore",
      gameId: "town",
    });
    const restore = () => {
      const server = new WorldServer({
        game: createTownGame({ seed: SEED, residentCount: 12, ...NO_ANIMALS }),
        worldId: "town-interior-restore",
        tickRate: 20,
        viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
        snapshot: JSON.parse(JSON.stringify(snapshot)),
        logger: silentLogger(),
      });
      return { server, world: server.world, worldEid: server.world.findByKind("world")[0]! };
    };
    const restoredA = restore();
    const restoredB = restore();
    expect(restoredA.world.getComponent(restoredA.worldEid, TownInteriors)).toEqual(
      first.world.getComponent(worldEid, TownInteriors),
    );
    expect(restoredA.world.getComponent(aliceEid, VisitorIndoor)).toEqual(
      first.world.getComponent(aliceEid, VisitorIndoor),
    );
    expect(restoredA.world.getComponent(aliceEid, VisitorInfo)).toEqual({ name: "alice" });
    expect(restoredA.world.getComponent(restoredA.worldEid, TownStats)!.interiorVisits).toBe(1);
    // Step both restored copies identically: deterministic continuation.
    for (let i = 0; i < 10; i += 1) {
      restoredA.server.step();
      restoredB.server.step();
    }
    const snapA = serializeWorld(restoredA.world, { worldId: "town-interior-restore", gameId: "town" });
    const snapB = serializeWorld(restoredB.world, { worldId: "town-interior-restore", gameId: "town" });
    expect(snapA.entities).toEqual(snapB.entities);
    // Reconnect owns the same visitor; movement remains ignored while inside.
    const conn = new FakeConnection("alice-restored");
    const rewelcome = join(restoredA.server, conn, "alice");
    expect(rewelcome.entityId).toBe(aliceEid);
    restoredA.server.step();
    const beforeMove = restoredA.world.getTransform(aliceEid)!;
    sendCommand(restoredA.server, conn, "move", { dx: 1, dy: 0 });
    restoredA.server.step();
    expect(restoredA.world.getTransform(aliceEid)).toEqual(beforeMove);
    expect(auditTownMoney(restoredA.world)!.conserved).toBe(true);
  });

  it("is deterministic across fresh runs including daily housing progression", () => {
    const run = () => {
      const game = createTownGame({ seed: SEED, residentCount: 12, ...NO_ANIMALS });
      const server = new WorldServer({
        game,
        worldId: "town-interiors-det",
        tickRate: 20,
        viewRadius: 0,
        logger: silentLogger(),
      });
      server.world.setTick(TOWN_TICKS_PER_DAY - 1);
      server.step(); // cross day rollover -> daily settlement + interiors pass
      for (let i = 0; i < 20; i += 1) server.step();
      return serializeWorld(server.world, { worldId: "town-interiors-det", gameId: "town" });
    };
    const a = run();
    const b = run();
    expect(a.entities).toEqual(b.entities);
    expect(a.tick).toBe(b.tick);
  });

  it("includes home/interior context in AI observations and keeps directives working indoors", () => {
    const { server, world, worldEid } = makeServer(12);
    server.step();
    const row = residentRows(world).find((r) => r.info.id === "r01")!;
    const eid = row.eid;
    setResidentState(world, eid, {
      activity: "sleeping",
      goal: "sleep",
      placeId: "home-01",
      indoor: true,
    });
    const observation = buildObservation(world, eid)!;
    expect(observation).not.toBeNull();
    expect(observation.home.homeId).toBe("home-01");
    expect(observation.home.tier).toBe(1);
    expect(observation.home.capacity).toBe(4);
    expect(observation.home.comfort).toBeGreaterThan(0);
    expect(observation.home.furniture.beds).toBeGreaterThanOrEqual(1);
    expect(observation.interiors.current).toMatchObject({
      buildingId: "home-01",
      type: "home",
      access: "private",
    });
    expect(observation.interiors.services.tavernSeatsFree).toBe(14);
    expect(observation.interiors.services.clinicBedsFree).toBe(3);
    expect(observation.interiors.services.schoolDesksFree).toBe(20);
    expect(observation.interiors.services.shopCountersFree).toBe(3);
    // AI directive works indoors (wait keeps place/brain) and go_to routes out.
    expect(
      applyAiDecision(
        world,
        eid,
        { action: "wait", target: null, reason: "stay in" },
        { tick: world.tick, ttlTicks: 5 },
      ),
    ).toBe(true);
    server.step();
    const stateAfterWait = world.getComponent(eid, ResidentState)!;
    expect(stateAfterWait.brain).toBe("ai");
    expect(stateAfterWait.placeId).toBe("home-01");
    expect(
      applyAiDecision(
        world,
        eid,
        { action: "go_to", target: "tavern", reason: "visit tavern" },
        { tick: world.tick, ttlTicks: 200 },
      ),
    ).toBe(true);
    for (let i = 0; i < 120; i += 1) server.step();
    const stateAfterGo = world.getComponent(eid, ResidentState)!;
    expect(stateAfterGo.goal).toBe("ai");
    expect(["commuting", "leisure", "socializing"]).toContain(stateAfterGo.activity);
    expect(worldEid).toBeDefined();
  });

  it("offline advance is capped, deterministic, conserves money/stats/wallets and upgrades overcrowded homes via treasury", () => {
    const build = () => {
      const { server, world, worldEid } = makeServer(12, "town-interiors-offline");
      for (let i = 0; i < 200; i += 1) server.step();
      const rows = residentRows(world);
      for (const row of rows.slice(0, 5)) setHome(world, row.eid, "home-01"); // 5 > tier1 cap 4
      patchEconomy(world, worldEid, (eco) => {
        eco.market.stock.timber = 10;
      });
      patchInterior(world, worldEid, "home-01", { tier: 1, cleanliness: 70, condition: 60 });
      return { world, worldEid };
    };
    const a = build();
    const b = build();
    const statsBefore = JSON.stringify(a.world.getComponent(a.worldEid, TownStats));
    const walletsBefore = residentRows(a.world).map((row) => [
      row.info.id,
      a.world.getComponent(row.eid, ResidentEconomy)!.wallet,
    ]);
    const auditBefore = auditTownMoney(a.world)!;
    const fromTick = a.world.tick;
    const runOffline = (ctx: { world: any }, days: number) => {
      const toTick = fromTick + days * TOWN_TICKS_PER_DAY;
      ctx.world.setTick(toTick);
      advanceTownOffline(
        ctx.world,
        {
          fromTick,
          toTick,
          elapsedTicks: toTick - fromTick,
          elapsedMs: (toTick - fromTick) * 50,
          appliedMs: (toTick - fromTick) * 50,
          tickRate: 20,
        },
        SEED,
      );
    };
    runOffline(a, 100);
    runOffline(b, 100);
    // TownStats and resident wallets are untouched offline; money stays conserved.
    expect(JSON.stringify(a.world.getComponent(a.worldEid, TownStats))).toBe(statsBefore);
    expect(residentRows(a.world).map((row) => [
      row.info.id,
      a.world.getComponent(row.eid, ResidentEconomy)!.wallet,
    ])).toEqual(walletsBefore);
    const auditAfter = auditTownMoney(a.world)!;
    expect(auditAfter.conserved).toBe(true);
    expect(auditAfter.total).toBe(auditBefore.total);
    expect(auditAfter.townMoney).toBe(auditBefore.townMoney);
    // Deterministic state and bounded ranges; one overcrowded home upgraded from treasury.
    expect(getInteriors(a.world, a.worldEid)).toEqual(getInteriors(b.world, b.worldEid));
    expect(getInteriors(a.world, a.worldEid).buildings["home-01"]!.tier).toBe(2);
    expect(getInteriors(a.world, a.worldEid).lastDailyDay).toBeGreaterThanOrEqual(101);
    for (const def of INTERIOR_DEF_LIST) {
      const state = getInteriors(a.world, a.worldEid).buildings[def.id]!;
      expect(state.cleanliness).toBeGreaterThanOrEqual(0);
      expect(state.cleanliness).toBeLessThanOrEqual(100);
      expect(state.condition).toBeGreaterThanOrEqual(20);
      expect(state.condition).toBeLessThanOrEqual(100);
      expect(state.comfort).toBeGreaterThanOrEqual(0);
      expect(state.comfort).toBeLessThanOrEqual(100);
    }
  });

  it("stays healthy and bounded over a 30-day lab run with interiors", () => {
    const result = runTownSim({
      days: 30,
      residents: 8,
      wildlife: 0,
      domestic: 0,
      seed: SEED,
      sampleEvery: TOWN_TICKS_PER_DAY,
    });
    const summary = result.summary;
    expect(summary.invariants.ok).toBe(true);
    expect(summary.invariants.invalidInteriors).toBe(0);
    expect(summary.invariants.homeOverCapacity).toBe(0);
    expect(summary.invariants.visitorsIndoorInvalid).toBe(0);
    expect(summary.economy.conserved).toBe(true);
    expect(summary.interiors.buildings).toBe(33);
    expect(summary.interiors.homes).toBe(18);
    const tierTotal =
      (summary.interiors.tiers["1"] ?? 0) +
      (summary.interiors.tiers["2"] ?? 0) +
      (summary.interiors.tiers["3"] ?? 0);
    expect(tierTotal).toBe(18);
    expect(summary.interiors.avgHomeComfort).toBeGreaterThan(0);
    expect(summary.interiors.avgHomeCleanliness).toBeGreaterThan(0);
    expect(summary.stats.homeUpgrades).toBeGreaterThan(0);
    expect(summary.stats.furnitureBought).toBeGreaterThan(0);
    expect(summary.stats.homeCleanings).toBeGreaterThan(0);
    expect(summary.interiors.overcrowdedHomes).toBe(0);
    expect(summary.stats.interiorVisits).toBe(0);
    expect(summary.residents).toBeGreaterThanOrEqual(8);
    expect(summary.residentLifecycle.missingWorkerRoles).toEqual([]);
    expect(summary.needs.avg.hunger).toBeGreaterThan(30);
    expect(summary.emotions.avg.joy).toBeGreaterThan(25);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
    expect(summary.snapshotBytes).toBeLessThan(350_000);
    expect(summary.msPerTick).toBeLessThan(10);
    expect(result.dayMetrics.at(-1)!.interiors.homes).toBe(18);
  }, 120_000);
});
