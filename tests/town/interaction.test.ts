import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import type { ClientConnection } from "../../src/server/connection.js";
import { WorldServer } from "../../src/server/world-server.js";
import {
  DEFAULT_TOWN_SEED,
  GOOD_IDS,
  INTERACTION_TOPICS,
  Emotions,
  ResidentEconomy,
  ResidentFamily,
  ResidentInfo,
  ResidentMemory,
  ResidentNeeds,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  ResidentVisitorBonds,
  TOWN_DEFAULT_VIEW_RADIUS,
  TOWN_TICKS_PER_DAY,
  TownEconomy,
  TownInteriors,
  TownStats,
  VISITOR_BOND_MAX_EDGES,
  VISITOR_INITIAL_WALLET,
  VISITOR_INVENTORY_MAX_STACK,
  VISITOR_INVENTORY_MAX_UNITS,
  VisitorIndoor,
  VisitorProfile,
  VisitorQuests,
  advanceTownOffline,
  auditTownMoney,
  buildQuestOffers,
  cloneEconomy,
  createTownGame,
  createTownSim,
  generateTownMap,
  writeTownEconomy,
  type QuestOffer,
  type ResidentInfoComponent,
  type VisitorProfileComponent,
  type VisitorQuestsComponent,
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
      for (const id of msg.remove as number[]) view.delete(Number(id));
    }
    return view;
  }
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

function makeServer(residents = 12, worldId = "town-interaction") {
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

/** Run one command at an exact logical tick (commands see tick T, systems run after). */
function runCommand(
  server: WorldServer,
  conn: FakeConnection,
  tick: number,
  name: string,
  payload?: unknown,
): void {
  server.world.setTick(tick - 1);
  sendCommand(server, conn, name, payload);
  server.step();
}

function eventCount(conn: FakeConnection): number {
  return conn.events().length;
}

function eventsSince(
  conn: FakeConnection,
  name: string,
  fromIndex = 0,
): Array<{ name: string; payload?: any }> {
  return conn.events().slice(fromIndex).filter((event) => event.name === name);
}

function lastEvent(conn: FakeConnection, name: string, fromIndex = 0): any {
  const events = eventsSince(conn, name, fromIndex);
  return events.at(-1)?.payload;
}

function doorCenter(id: string): { x: number; y: number } {
  const building = MAP.buildings.find((b) => b.id === id);
  if (!building) throw new Error(`building ${id} missing`);
  return { x: building.door.x + 0.5, y: building.door.y + 0.5 };
}

function residentRows(world: any): Array<{ eid: number; info: ResidentInfoComponent }> {
  return (world.query(ResidentInfo) as number[])
    .map((eid) => ({ eid, info: world.getComponent(eid, ResidentInfo) as ResidentInfoComponent }))
    .sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0));
}

function residentRow(world: any, id: string): { eid: number; info: ResidentInfoComponent } {
  const row = residentRows(world).find((r) => r.info.id === id);
  if (!row) throw new Error(`resident ${id} missing`);
  return row;
}

function placeVisitor(world: any, eid: number, x: number, y: number): void {
  world.updateTransform(eid, { x, y, space: "default" });
}

function setResidentState(
  world: any,
  eid: number,
  patch: Record<string, unknown>,
): void {
  const current = world.getComponent(eid, ResidentState);
  world.setComponent(eid, ResidentState, { ...current, ...patch });
}

function makeResidentAvailable(
  world: any,
  row: { eid: number; info: ResidentInfoComponent },
  x: number,
  y: number,
  activity = "leisure",
): void {
  world.updateTransform(row.eid, { x, y, space: "default" });
  world.setComponent(row.eid, ResidentState, {
    activity,
    goal: "leisure",
    placeId: "plaza",
    brain: "bt",
    indoor: false,
  });
}

function makeResidentIndoor(
  world: any,
  row: { eid: number; info: ResidentInfoComponent },
  buildingId: string,
  activity = "eating",
  goal = "lunch",
): void {
  const door = doorCenter(buildingId);
  world.updateTransform(row.eid, { x: door.x, y: door.y, space: "default" });
  world.setComponent(row.eid, ResidentState, {
    activity,
    goal,
    placeId: buildingId,
    brain: "bt",
    indoor: true,
  });
}

function setWallet(world: any, worldEid: number, eid: number, target: number): void {
  const profile = world.getComponent(eid, VisitorProfile) as VisitorProfileComponent;
  const delta = target - profile.wallet;
  if (delta === 0) return;
  const economy = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
  economy.externalBalance -= delta;
  world.setComponent(eid, VisitorProfile, { ...profile, wallet: target });
  writeTownEconomy(world, economy);
}

function patchEconomy(world: any, worldEid: number, mutator: (economy: any) => void): void {
  const next = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
  mutator(next);
  world.setComponent(worldEid, TownEconomy, next);
}

function patchInterior(
  world: any,
  worldEid: number,
  id: string,
  patch: Record<string, unknown>,
): void {
  const current = world.getComponent(worldEid, TownInteriors)!;
  const prev = current.buildings[id]!;
  world.setComponent(worldEid, TownInteriors, {
    ...current,
    buildings: {
      ...current.buildings,
      [id]: { ...prev, ...patch, furniture: prev.furniture },
    },
  });
}

/** Conserved transfer of a resident wallet into the treasury (for reward fallback tests). */
function drainResidentWallet(world: any, worldEid: number, eid: number): void {
  const econ = world.getComponent(eid, ResidentEconomy)!;
  if (econ.wallet <= 0) return;
  const economy = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
  economy.treasury += econ.wallet;
  world.setComponent(eid, ResidentEconomy, { ...econ, wallet: 0 });
  writeTownEconomy(world, economy);
}

function setOffers(
  world: any,
  worldEid: number,
  eid: number,
  offers: QuestOffer[],
  day = 1,
): void {
  const current = world.getComponent(eid, VisitorQuests) as VisitorQuestsComponent;
  world.setComponent(eid, VisitorQuests, {
    ...current,
    offersDay: day,
    offers,
  });
}

function offer(overrides: Partial<QuestOffer> & Pick<QuestOffer, "id" | "templateId">): QuestOffer {
  const template = overrides.templateId;
  return {
    giverId: "r01",
    giverName: "R01",
    title: `测试-${template}`,
    description: `测试委托 ${template}`,
    target: 1,
    rewardCoins: 5,
    rewardStanding: 3,
    day: 1,
    ...overrides,
  };
}

function assertConserved(world: any, worldEid: number): void {
  const audit = auditTownMoney(world)!;
  expect(audit.conserved).toBe(true);
  const stats = world.getComponent(worldEid, TownStats)!;
  expect(stats.moneySupply).toBe(audit.townMoney);
}

describe("town interaction: visitor profile, wallet and conservation", () => {
  it("creates a replicated persisted visitor profile funded from external balance and conserves money", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;

    const profile = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(profile).toMatchObject({
      wallet: VISITOR_INITIAL_WALLET,
      inventory: {},
      standing: 0,
      totalEarned: 0,
      totalSpent: 0,
      talks: 0,
      trades: 0,
      gifts: 0,
      questsCompleted: 0,
    });
    expect(world.getComponent(aliceEid, VisitorQuests)).toMatchObject({
      offersDay: 0,
      offers: [],
      active: [],
      completedCount: 0,
    });
    const audit = auditTownMoney(world)!;
    expect(audit.visitors).toBe(VISITOR_INITIAL_WALLET * 2);
    expect(audit.external).toBe(-VISITOR_INITIAL_WALLET * 2);
    expect(audit.conserved).toBe(true);
    assertConserved(world, worldEid);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.moneySupply).toBe(audit.townMoney);

    // Replicated to both clients (VisitorProfile + VisitorQuests).
    expect(alice.view().get(aliceEid)?.components.VisitorProfile).toMatchObject({
      wallet: VISITOR_INITIAL_WALLET,
    });
    expect(bob.view().get(aliceEid)?.components.VisitorQuests).toMatchObject({ active: [] });
    const content = alice.events().find((event) => event.name === "content")?.payload;
    expect(content.interaction.topics.map((topic: any) => topic.id)).toEqual([
      ...INTERACTION_TOPICS,
    ]);
    expect(content.interaction.venues).toHaveLength(6);
    expect(content.interaction.questTemplates).toHaveLength(7);
    expect(content.interaction.initialWallet).toBe(VISITOR_INITIAL_WALLET);

    // Reconnect keeps the same visitor entity and does not re-fund the wallet.
    server.detachConnection(alice);
    const aliceBack = new FakeConnection("alice-2");
    const rewelcome = join(server, aliceBack, "alice");
    expect(rewelcome.entityId).toBe(aliceEid);
    server.step();
    expect((world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent).wallet).toBe(
      VISITOR_INITIAL_WALLET,
    );
    expect(auditTownMoney(world)!.conserved).toBe(true);
  });
});

describe("town interaction: dialogue (talk)", () => {
  it("validates payloads, target, sleeping/commuting, indoor rules, distance and cooldowns without mutating state", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;
    const r01 = residentRow(world, "r01");
    const r02 = residentRow(world, "r02");
    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };

    const memoryBefore = JSON.stringify(world.getComponent(r01.eid, ResidentMemory));
    const profileBefore = JSON.stringify(world.getComponent(aliceEid, VisitorProfile));
    const statsBefore = JSON.stringify(world.getComponent(worldEid, TownStats));
    const bobMark = eventCount(bob);
    let mark = eventCount(alice);

    // Invalid payload / unknown topic.
    runCommand(server, alice, 1100, "talk", {});
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "invalid_payload",
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1101, "talk", { residentId: "r01", topic: "nope" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "unknown_topic",
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1102, "talk", { residentId: "nope" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "unknown_resident",
    });

    // Sleeping and commuting residents are unavailable.
    placeVisitor(world, aliceEid, plaza.x + 0.2, plaza.y);
    makeResidentAvailable(world, r01, plaza.x, plaza.y);
    setResidentState(world, r01.eid, { activity: "sleeping", goal: "sleep" });
    mark = eventCount(alice);
    runCommand(server, alice, 1110, "talk", { residentId: "r01" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "sleeping",
      residentId: "r01",
    });
    mark = eventCount(alice);
    setResidentState(world, r01.eid, { activity: "commuting", goal: "work" });
    runCommand(server, alice, 1111, "talk", { residentId: "r01" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({ ok: false, reason: "commuting" });

    // Distance outdoors.
    makeResidentAvailable(world, r01, plaza.x + 8, plaza.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1112, "talk", { residentId: "r01" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({ ok: false, reason: "too_far" });

    // Indoor resident requires the visitor inside the same public building.
    makeResidentIndoor(world, r01, "tavern");
    placeVisitor(world, aliceEid, doorCenter("tavern").x, doorCenter("tavern").y + 1);
    mark = eventCount(alice);
    runCommand(server, alice, 1113, "talk", { residentId: "r01" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "resident_indoors",
    });

    // Enter tavern, then indoor resident is reachable; outdoor resident is not.
    makeResidentIndoor(world, r01, "tavern");
    runCommand(server, alice, 1120, "enter", { buildingId: "tavern" });
    expect(world.getComponent(aliceEid, VisitorIndoor)).toMatchObject({ buildingId: "tavern" });
    makeResidentIndoor(world, r01, "tavern");
    makeResidentAvailable(world, r02, doorCenter("tavern").x + 0.5, doorCenter("tavern").y);
    mark = eventCount(alice);
    runCommand(server, alice, 1121, "talk", { residentId: "r02" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({
      ok: false,
      reason: "resident_not_here",
    });

    // Rejections never mutated visitor profile, bonds or visitor-visible stats, and stayed scoped.
    expect(JSON.stringify(world.getComponent(aliceEid, VisitorProfile))).toBe(profileBefore);
    expect(world.hasComponent(r01.eid, ResidentVisitorBonds)).toBe(false);
    expect(
      (world.getComponent(r01.eid, ResidentMemory) as any).memories.some(
        (entry: any) => typeof entry.summary === "string" && entry.summary.includes("alice"),
      ),
    ).toBe(false);
    const statsNow = world.getComponent(worldEid, TownStats)!;
    const statsBeforeObj = JSON.parse(statsBefore);
    expect(statsNow.visitorTalks).toBe(statsBeforeObj.visitorTalks);
    expect(statsNow.visitorTrades).toBe(statsBeforeObj.visitorTrades);
    expect(statsNow.visitorGifts).toBe(statsBeforeObj.visitorGifts);
    expect(eventsSince(bob, "dialogue", bobMark)).toHaveLength(0);

    // Cooldown: success then repeat is blocked by per-visitor and per-resident cooldowns.
    makeResidentIndoor(world, r01, "tavern");
    mark = eventCount(alice);
    runCommand(server, alice, 1130, "talk", { residentId: "r01", topic: "greet" });
    const ok = lastEvent(alice, "dialogue", mark);
    expect(ok).toMatchObject({ ok: true, residentId: "r01", topic: "greet" });
    expect(ok.tick).toBe(1130);
    mark = eventCount(alice);
    runCommand(server, alice, 1131, "talk", { residentId: "r01", topic: "work" });
    const blocked = lastEvent(alice, "dialogue", mark);
    expect(blocked).toMatchObject({ ok: false, reason: "cooldown" });
    expect(blocked.retryAfterTicks).toBeGreaterThan(0);
    // Different resident after per-visitor cooldown passes, while same resident still waits.
    makeResidentIndoor(world, r02, "tavern");
    runCommand(server, alice, 1170, "talk", { residentId: "r02", topic: "town" });
    expect(
      eventsSince(alice, "dialogue").filter((e) => e.payload?.ok === true).at(-1)?.payload,
    ).toMatchObject({ ok: true, residentId: "r02" });
    mark = eventCount(alice);
    runCommand(server, alice, 1171, "talk", { residentId: "r01" });
    expect(lastEvent(alice, "dialogue", mark)).toMatchObject({ ok: false, reason: "cooldown" });
  });

  it("generates deterministic contextual Chinese dialogue for topics, mood, family and role", () => {
    const run = () => {
      const ctx = makeServer();
      const alice = new FakeConnection("alice-conn");
      const welcome = join(ctx.server, alice, "alice");
      ctx.server.step();
      const aliceEid = welcome.entityId as number;
      const rows = residentRows(ctx.world);
      const farmer = rows.find((row) => row.info.role === "farmer")!;
      const baker = rows.find((row) => row.info.role === "baker")!;
      const spouse = rows.find((row) => row.eid !== farmer.eid && row.info.id !== farmer.info.id)!;
      const child = rows.find(
        (row) => row.eid !== farmer.eid && row.eid !== spouse.eid,
      )!;
      const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
      placeVisitor(ctx.world, aliceEid, plaza.x, plaza.y);
      // Configure deterministic resident context: family, home, mood, needs, skills, memory, relationships.
      ctx.world.setComponent(farmer.eid, ResidentFamily, {
        spouseId: spouse.info.id,
        marriageTick: 100,
        widowed: false,
        courtshipPartnerId: null,
        courtshipStartTick: null,
        parentIds: [],
        childrenIds: [child.info.id],
        homeId: farmer.info.homeId,
      });
      ctx.world.setComponent(baker.eid, ResidentFamily, {
        spouseId: null,
        marriageTick: null,
        widowed: false,
        courtshipPartnerId: null,
        courtshipStartTick: null,
        parentIds: [],
        childrenIds: [],
        homeId: baker.info.homeId,
      });
      patchInterior(ctx.world, ctx.worldEid, farmer.info.homeId, {
        tier: 2,
        cleanliness: 85,
        condition: 80,
        comfort: 71,
      });
      ctx.world.setComponent(farmer.eid, Emotions, {
        fear: 5,
        joy: 30,
        anger: 10,
        sadness: 70,
        disgust: 3,
      });
      ctx.world.setComponent(farmer.eid, ResidentNeeds, {
        hunger: 25,
        thirst: 80,
        energy: 80,
        social: 20,
        hygiene: 80,
      });
      ctx.world.setComponent(farmer.eid, ResidentSkills, {
        levels: { farming: 42, social: 20 },
        progress: {},
      });
      ctx.world.setComponent(farmer.eid, ResidentMemory, {
        memories: [
          {
            tick: 1100,
            kind: "social",
            importance: 30,
            valence: 20,
            placeId: "plaza",
            summary: "昨天在广场听人唱歌",
          },
        ],
        lastDecayDay: 1,
      });
      ctx.world.setComponent(farmer.eid, ResidentRelationships, {
        edges: [
          {
            id: spouse.info.id,
            familiarity: 60,
            trust: 60,
            affection: 70,
            conflict: 0,
            lastContactDay: 1,
          },
          {
            id: child.info.id,
            familiarity: 30,
            trust: 20,
            affection: 20,
            conflict: 50,
            lastContactDay: 1,
          },
        ],
        lastDecayDay: 1,
      });
      makeResidentAvailable(ctx.world, farmer, plaza.x + 0.5, plaza.y, "working");
      // Make sure the farmer state matches the farm workplace for work topic context.
      ctx.world.setComponent(farmer.eid, ResidentState, {
        activity: "working",
        goal: "work",
        placeId: "farm-field",
        brain: "bt",
        indoor: false,
      });
      const farmerTexts: Record<string, string> = {};
      let tick = 1200;
      for (const topic of INTERACTION_TOPICS) {
        makeResidentAvailable(ctx.world, farmer, plaza.x + 0.5, plaza.y, "working");
        ctx.world.setComponent(farmer.eid, ResidentState, {
          activity: "working",
          goal: "work",
          placeId: "farm-field",
          brain: "bt",
          indoor: false,
        });
        makeResidentAvailable(ctx.world, baker, plaza.x - 0.5, plaza.y, "working");
        ctx.world.setComponent(baker.eid, ResidentState, {
          activity: "working",
          goal: "work",
          placeId: "bakery",
          brain: "bt",
          indoor: false,
        });
        const mark = eventCount(alice);
        if (topic === "greet") {
          runCommand(ctx.server, alice, tick, "talk", {
            residentId: farmer.info.id,
            topic,
          });
          farmerTexts[topic] = lastEvent(alice, "dialogue", mark).text;
          // Talk to the baker (different resident) to verify role/workplace variation.
          makeResidentAvailable(ctx.world, baker, plaza.x - 0.5, plaza.y, "working");
          ctx.world.setComponent(baker.eid, ResidentState, {
            activity: "working",
            goal: "work",
            placeId: "bakery",
            brain: "bt",
            indoor: false,
          });
          runCommand(ctx.server, alice, tick + 2, "talk", {
            residentId: baker.info.id,
            topic: "work",
          });
          const bakerPayload = lastEvent(alice, "dialogue");
          expect(bakerPayload).toMatchObject({ ok: true, residentId: baker.info.id });
          expect(bakerPayload.text).toContain("面包师");
          expect(bakerPayload.text).toContain("面包房");
          tick += 22;
          continue;
        }
        runCommand(ctx.server, alice, tick, "talk", { residentId: farmer.info.id, topic });
        const payload = lastEvent(alice, "dialogue", mark);
        expect(payload).toMatchObject({ ok: true, residentId: farmer.info.id, topic });
        farmerTexts[topic] = payload.text;
        tick += 20;
      }
      return {
        farmer: farmer.info,
        spouse: spouse.info,
        baker: baker.info,
        texts: farmerTexts,
        contentEvents: null,
      };
    };
    const a = run();
    const b = run();
    expect(a.texts).toEqual(b.texts);
    expect(new Set(Object.values(a.texts)).size).toBe(INTERACTION_TOPICS.length);
    for (const [topic, text] of Object.entries(a.texts)) {
      expect(text.length).toBeGreaterThan(10);
      expect(text.length).toBeLessThanOrEqual(240);
      expect(/[\u4e00-\u9fff]/.test(text)).toBe(true);
      expect(text).toContain(a.farmer.name);
      expect(typeof topic).toBe("string");
    }
    // Work topic includes role, workplace, skill level and wallet context.
    expect(a.texts.work).toContain("农夫");
    expect(a.texts.work).toContain("农田");
    expect(a.texts.work).toContain("农耕");
    expect(a.texts.work).toContain("42级");
    expect(a.texts.work).toContain("硬币");
    // Family topic includes spouse/children/home tier/comfort.
    expect(a.texts.family).toContain(a.spouse.name);
    expect(a.texts.family).toContain("1个孩子");
    expect(a.texts.family).toContain("家庭住宅");
    expect(a.texts.family).toContain("71");
    // Mood topic includes dominant emotion, unmet need and recent memory.
    expect(a.texts.mood).toContain("难过");
    expect(a.texts.mood).toContain("有点饿");
    expect(a.texts.mood).toContain("最近印象最深的是");
    // Town topic includes standing/reputation context and weather/phase phrasing.
    expect(a.texts.town).toContain("声望");
    // Quest/help topics reference quest board/trade venues.
    expect(a.texts.quest).toContain("委托");
    expect(a.texts.help).toContain("集市");
    expect(a.texts.help).toContain("木工坊");
  });

  it("updates bonds, memory, small emotions, standing and stats from a successful talk", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    const bobEid = join(server, bob, "bob").entityId as number;
    server.step();
    const aliceEid = welcome.entityId as number;
    const r01 = residentRow(world, "r01");
    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y, "working");
    const joyBefore = (world.getComponent(r01.eid, Emotions) as any).joy;
    const bobMark = eventCount(bob);
    const mark = eventCount(alice);
    runCommand(server, alice, 1200, "talk", { residentId: "r01", topic: "work" });
    const payload = lastEvent(alice, "dialogue", mark);
    expect(payload).toMatchObject({
      action: "talk",
      ok: true,
      residentId: "r01",
      residentName: r01.info.name,
      topic: "work",
      standing: 1,
      bond: { familiarity: 3, trust: 1, affection: 2, talkCount: 1 },
    });
    expect(typeof payload.text).toBe("string");
    expect(payload.text.length).toBeGreaterThan(8);
    expect(payload.text.length).toBeLessThanOrEqual(240);
    expect(/[\u4e00-\u9fff]/.test(payload.text)).toBe(true);
    expect(payload.text).toContain(r01.info.name);
    expect(eventsSince(bob, "dialogue", bobMark)).toHaveLength(0);

    const profile = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(profile).toMatchObject({ standing: 1, talks: 1 });
    const bonds = world.getComponent(r01.eid, ResidentVisitorBonds) as any;
    expect(bonds.edges).toHaveLength(1);
    expect(bonds.edges[0]).toMatchObject({
      visitorKey: "alice",
      familiarity: 3,
      trust: 1,
      affection: 2,
      talkCount: 1,
      lastTick: 1200,
    });
    const memory = world.getComponent(r01.eid, ResidentMemory) as any;
    expect(
      memory.memories.some(
        (entry: any) =>
          entry.kind === "social" &&
          typeof entry.summary === "string" &&
          entry.summary.includes("alice"),
      ),
    ).toBe(true);
    const joyAfter = (world.getComponent(r01.eid, Emotions) as any).joy;
    expect(joyAfter).toBeGreaterThanOrEqual(joyBefore);
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.visitorTalks).toBe(1);
    expect(world.getComponent(r01.eid, Emotions)).toBeDefined();
    assertConserved(world, worldEid);

    // Second talk to another resident increments stats but not standing (first meeting only once).
    const r02 = residentRow(world, "r02");
    makeResidentAvailable(world, r02, plaza.x + 0.5, plaza.y);
    runCommand(server, alice, 1203, "talk", { name: r02.info.name, topic: "greet" });
    expect(
      eventsSince(alice, "dialogue").filter((e) => e.payload?.ok === true).at(-1)?.payload,
    ).toMatchObject({ ok: true, residentId: "r02" });
    // First meeting with each distinct resident adds +1 standing.
    expect((world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent).standing).toBe(2);
    expect((world.getComponent(worldEid, TownStats) as any).visitorTalks).toBe(2);

    // Bond cap: adding a 9th visitor evicts the weakest edge (max 8).
    world.setComponent(r01.eid, ResidentVisitorBonds, {
      edges: Array.from({ length: VISITOR_BOND_MAX_EDGES }, (_, i) => ({
        visitorKey: `guest-${i}`,
        familiarity: 10 + i,
        trust: 10 + i,
        affection: 10 + i,
        gifts: 0,
        talkCount: 1,
        lastTick: 1000 + i,
      })),
      lastDecayDay: 1,
    });
    placeVisitor(world, bobEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    const bondsMark = eventCount(bob);
    runCommand(server, bob, 1300, "talk", { residentId: "r01", topic: "greet" });
    expect(lastEvent(bob, "dialogue", bondsMark)).toMatchObject({ ok: true, residentId: "r01" });
    const stored = world.getComponent(r01.eid, ResidentVisitorBonds) as any;
    expect(stored.edges).toHaveLength(VISITOR_BOND_MAX_EDGES);
    expect(stored.edges.some((edge: any) => edge.visitorKey === "bob")).toBe(true);
    expect(stored.edges.some((edge: any) => edge.visitorKey === "guest-0")).toBe(false);
  });
});

describe("town interaction: trade and gifts", () => {
  it("lists wallet/inventory/venue prices and stock", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    join(server, alice, "alice");
    server.step();
    runCommand(server, alice, 1200, "trade", { action: "list" });
    const payload = lastEvent(alice, "trade");
    expect(payload).toMatchObject({
      action: "list",
      ok: true,
      wallet: VISITOR_INITIAL_WALLET,
      inventory: {},
      inventoryUnits: 0,
      maxUnits: VISITOR_INVENTORY_MAX_UNITS,
      maxStack: VISITOR_INVENTORY_MAX_STACK,
      standing: 0,
    });
    expect(payload.venues).toHaveLength(6);
    const market = payload.venues.find((v: any) => v.id === "market");
    const shop = payload.venues.find((v: any) => v.id === "shop");
    const carpentry = payload.venues.find((v: any) => v.id === "carpentry");
    expect(market).toMatchObject({ requiresInside: true, open: true });
    expect(market.sells.find((row: any) => row.goodId === "bread").price).toBe(
      market.sells.find((row: any) => row.goodId === "vegetables").price,
    );
    expect(shop.sells.find((row: any) => row.goodId === "bread").price).toBe(
      market.sells.find((row: any) => row.goodId === "bread").price + 1,
    );
    expect(carpentry.requiresInside).toBe(false);
    expect(market.buys.map((row: any) => row.goodId)).toEqual([...GOOD_IDS]);
    void worldEid;
  });

  it("requires entering public venues, validates closed hours/proximity, buys/sells with conserved accounts", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.grain = 20;
      eco.market.stock.bread = 5;
      eco.workplaces["shop"]!.stock.bread = 20;
    });
    const shopDoor = doorCenter("shop");
    placeVisitor(world, aliceEid, shopDoor.x, shopDoor.y);
    const bobMark = eventCount(bob);
    let mark = eventCount(alice);

    // Public venues require being inside (at the door outdoors => not_inside).
    runCommand(server, alice, 1200, "trade", { action: "buy", goodId: "bread", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({
      action: "buy",
      ok: false,
      reason: "not_inside",
    });

    // Far from any venue.
    mark = eventCount(alice);
    placeVisitor(world, aliceEid, 5.5, 5.5);
    runCommand(server, alice, 1201, "trade", { action: "buy", goodId: "bread", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "too_far" });

    // Unknown good / invalid qty / unknown venue / unknown action.
    runCommand(server, alice, 1202, "trade", { action: "buy", goodId: "nope", qty: 1 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "unknown_good" });
    runCommand(server, alice, 1203, "trade", { action: "buy", goodId: "bread", qty: 0 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "invalid_qty" });
    runCommand(server, alice, 1204, "trade", { action: "buy", goodId: "bread", buildingId: "nope" });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "unknown_venue" });
    runCommand(server, alice, 1205, "trade", { action: "fly", goodId: "bread" });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "unknown_action" });

    // Enter shop at noon and buy bread at shop markup (+1).
    placeVisitor(world, aliceEid, shopDoor.x, shopDoor.y);
    runCommand(server, alice, 1206, "enter", { buildingId: "shop" });
    expect(world.getComponent(aliceEid, VisitorIndoor)).toMatchObject({ buildingId: "shop" });
    const economyBefore = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
    mark = eventCount(alice);
    runCommand(server, alice, 1207, "trade", { action: "buy", goodId: "bread", qty: 2 });
    const buy = lastEvent(alice, "trade", mark);
    expect(buy).toMatchObject({
      action: "buy",
      ok: true,
      venueId: "shop",
      goodId: "bread",
      qty: 2,
      unitPrice: 3,
      total: 6,
      wallet: VISITOR_INITIAL_WALLET - 6,
      stock: 18,
    });
    expect(buy.inventory).toEqual({ bread: 2 });
    const profileAfterBuy = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(profileAfterBuy).toMatchObject({
      wallet: VISITOR_INITIAL_WALLET - 6,
      totalSpent: 6,
      trades: 1,
      inventory: { bread: 2 },
    });
    const economyAfterBuy = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
    expect(economyAfterBuy.workplaces["shop"]!.cash).toBe(economyBefore.workplaces["shop"]!.cash + 6);
    expect(economyAfterBuy.workplaces["shop"]!.stock.bread).toBe(18);
    expect(world.getComponent(worldEid, TownStats)!.visitorTrades).toBe(1);
    expect(world.getComponent(worldEid, TownStats)!.visitorCoinsSpent).toBe(6);
    assertConserved(world, worldEid);
    expect(eventsSince(bob, "trade", bobMark)).toHaveLength(0);

    // Trade cooldown blocks the next tick, then allows selling at wholesale.
    mark = eventCount(alice);
    runCommand(server, alice, 1208, "trade", { action: "sell", goodId: "bread", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "cooldown" });
    // Shop buys bread at wholesale (market price 2 - 1 = 1); however shop restock cap is 2*0.6*0.25=1?
    // Use market instead (sell cap 12 min) to verify wholesale sell.
    runCommand(server, alice, 1209, "exit", {});
    const marketDoor = doorCenter("market");
    placeVisitor(world, aliceEid, marketDoor.x, marketDoor.y);
    runCommand(server, alice, 1210, "enter", { buildingId: "market" });
    const beforeSell = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
    mark = eventCount(alice);
    runCommand(server, alice, 1211, "trade", { action: "sell", goodId: "bread", qty: 1 });
    const sell = lastEvent(alice, "trade", mark);
    expect(sell).toMatchObject({
      action: "sell",
      ok: true,
      venueId: "market",
      goodId: "bread",
      qty: 1,
      unitPrice: 1,
      total: 1,
      wallet: VISITOR_INITIAL_WALLET - 6 + 1,
      stock: 6,
    });
    expect(sell.inventory).toEqual({ bread: 1 });
    const economyAfterSell = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
    expect(economyAfterSell.market.cash).toBe(beforeSell.market.cash - 1);
    expect((world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent).totalEarned).toBe(1);
    expect(world.getComponent(worldEid, TownStats)!.visitorCoinsEarned).toBe(1);
    assertConserved(world, worldEid);

    // Market production reserve blocks buying when only reserve stock remains.
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.grain = 3; // productionReserve(grain) at popScale 0.25 = 3
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1214, "trade", { action: "buy", goodId: "grain", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({
      ok: false,
      reason: "insufficient_stock",
      available: 0,
    });
    // Closed hours reject even while inside (shop closes at 18:00 => tick 1800).
    runCommand(server, alice, 1216, "exit", {});
    placeVisitor(world, aliceEid, shopDoor.x, shopDoor.y);
    runCommand(server, alice, 1400, "enter", { buildingId: "shop" });
    mark = eventCount(alice);
    runCommand(server, alice, 1800, "trade", { action: "buy", goodId: "bread", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "closed" });
  });

  it("enforces inventory caps, funds/stock limits, venue stock caps and cash limits without mutation", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const welcome = join(server, alice, "alice");
    server.step();
    const aliceEid = welcome.entityId as number;
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.grain = 40;
      eco.market.stock.vegetables = 40;
      eco.market.stock.eggs = 40;
      eco.market.stock.clothes = 10;
      eco.market.stock.timber = 0;
    });
    setWallet(world, worldEid, aliceEid, 500);
    const marketDoor = doorCenter("market");
    placeVisitor(world, aliceEid, marketDoor.x, marketDoor.y);
    runCommand(server, alice, 1200, "enter", { buildingId: "market" });
    expect(world.getComponent(aliceEid, VisitorIndoor)).toMatchObject({ buildingId: "market" });

    // Insufficient funds: expensive bulk purchase over wallet.
    setWallet(world, worldEid, aliceEid, 5);
    let mark = eventCount(alice);
    runCommand(server, alice, 1201, "trade", { action: "buy", goodId: "grain", qty: 10 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "insufficient_funds" });
    expect((world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent).wallet).toBe(5);
    assertConserved(world, worldEid);

    // Stack cap: 9 per stack.
    setWallet(world, worldEid, aliceEid, 500);
    runCommand(server, alice, 1204, "trade", { action: "buy", goodId: "grain", qty: 9 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true, qty: 9 });
    mark = eventCount(alice);
    runCommand(server, alice, 1206, "trade", { action: "buy", goodId: "grain", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({
      ok: false,
      reason: "inventory_stack_full",
    });

    // Total unit cap 24: 9 grain + 9 vegetables + 6 eggs = 24; one more rejected.
    runCommand(server, alice, 1208, "trade", { action: "buy", goodId: "vegetables", qty: 9 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true });
    runCommand(server, alice, 1210, "trade", { action: "buy", goodId: "eggs", qty: 6 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true });
    const filled = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(Object.values(filled.inventory).reduce((a, b) => a + (b ?? 0), 0)).toBe(24);
    mark = eventCount(alice);
    runCommand(server, alice, 1212, "trade", { action: "buy", goodId: "clothes", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "inventory_full" });

    // Insufficient items / venue does not buy / venue stock full / venue cash low.
    mark = eventCount(alice);
    runCommand(server, alice, 1214, "trade", { action: "sell", goodId: "clothes", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "insufficient_items" });
    // Sell to market: set market stock to cap for grain (12 min cap) and verify rejection.
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.vegetables = 100;
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1216, "trade", { action: "sell", goodId: "vegetables", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "venue_stock_full" });
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.vegetables = 0;
      // Move market cash to treasury (conserved) so selling cannot be paid.
      eco.treasury += eco.market.cash;
      eco.market.cash = 0;
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1218, "trade", { action: "sell", goodId: "vegetables", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "venue_cash_low" });
    assertConserved(world, worldEid);
  });

  it("trades at the carpentry door (staff-only, no entry) during open hours and rejects out-of-range/closed", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const welcome = join(server, alice, "alice");
    server.step();
    const aliceEid = welcome.entityId as number;
    patchEconomy(world, worldEid, (eco) => {
      eco.workplaces["carpentry"]!.stock.furniture = 3;
      eco.workplaces["carpentry"]!.stock.timber = 0;
      eco.market.stock.timber = 10;
    });
    // Buy timber at market first (wood for carpentry).
    const marketDoor = doorCenter("market");
    placeVisitor(world, aliceEid, marketDoor.x, marketDoor.y);
    runCommand(server, alice, 1200, "enter", { buildingId: "market" });
    runCommand(server, alice, 1201, "trade", { action: "buy", goodId: "timber", qty: 2 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true, goodId: "timber", qty: 2 });
    runCommand(server, alice, 1202, "exit", {});
    const carpDoor = doorCenter("carpentry");
    placeVisitor(world, aliceEid, carpDoor.x, carpDoor.y);
    // Staff-only: enter denied.
    runCommand(server, alice, 1203, "enter", { buildingId: "carpentry" });
    expect(lastEvent(alice, "interior")).toMatchObject({ ok: false, reason: "staff_only" });
    // Out of range.
    placeVisitor(world, aliceEid, carpDoor.x + 5, carpDoor.y);
    let mark = eventCount(alice);
    runCommand(server, alice, 1204, "trade", { action: "buy", goodId: "furniture", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "too_far" });
    // At the door: buy furniture at retail market price.
    placeVisitor(world, aliceEid, carpDoor.x, carpDoor.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1206, "trade", { action: "buy", goodId: "furniture", qty: 1 });
    const buy = lastEvent(alice, "trade", mark);
    expect(buy).toMatchObject({ ok: true, venueId: "carpentry", goodId: "furniture", qty: 1 });
    expect(buy.unitPrice).toBe(8);
    // Sell timber to carpentry at wholesale.
    mark = eventCount(alice);
    runCommand(server, alice, 1208, "trade", { action: "sell", goodId: "timber", qty: 2 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({
      ok: true,
      venueId: "carpentry",
      goodId: "timber",
      qty: 2,
      unitPrice: 1,
    });
    assertConserved(world, worldEid);
    // Closed outside 08:00-17:00 (tick 480-1020 min => 800-1700; tick 1800 closed).
    placeVisitor(world, aliceEid, carpDoor.x, carpDoor.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1800, "trade", { action: "buy", goodId: "furniture", qty: 1 });
    expect(lastEvent(alice, "trade", mark)).toMatchObject({ ok: false, reason: "closed" });
  });

  it("gifts items into the resident household pantry with bond/memory/joy/standing and no duplication", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;
    const r01 = residentRow(world, "r01");
    patchEconomy(world, worldEid, (eco) => {
      eco.workplaces["shop"]!.stock.bread = 10;
    });
    const shopDoor = doorCenter("shop");
    placeVisitor(world, aliceEid, shopDoor.x, shopDoor.y);
    runCommand(server, alice, 1200, "enter", { buildingId: "shop" });
    runCommand(server, alice, 1201, "trade", { action: "buy", goodId: "bread", qty: 2 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true, inventory: { bread: 2 } });
    runCommand(server, alice, 1202, "exit", {});

    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    const pantryBefore = JSON.stringify(
      cloneEconomy(world.getComponent(worldEid, TownEconomy)!).households[r01.info.homeId],
    );
    const moneyBefore = auditTownMoney(world)!;
    const joyBefore = (world.getComponent(r01.eid, Emotions) as any).joy;
    const bobMark = eventCount(bob);
    const mark = eventCount(alice);
    runCommand(server, alice, 1204, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    const gift = lastEvent(alice, "trade", mark);
    expect(gift).toMatchObject({
      action: "gift",
      ok: true,
      goodId: "bread",
      qty: 1,
      residentId: "r01",
      residentName: r01.info.name,
      standing: 1,
      inventory: { bread: 1 },
    });
    expect(gift.bond).toMatchObject({ familiarity: 2, gifts: 1 });
    expect(gift.text).toContain("面包");
    const profile = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(profile).toMatchObject({ inventory: { bread: 1 }, gifts: 1, standing: 1 });
    const economyAfter = cloneEconomy(world.getComponent(worldEid, TownEconomy)!);
    const pantryAfter = economyAfter.households[r01.info.homeId]!.stock;
    expect(pantryAfter.bread ?? 0).toBe(
      (JSON.parse(pantryBefore).stock.bread ?? 0) + 1,
    );
    // Money unchanged and conserved; goods moved visitor inventory -> pantry (no duplication).
    expect(auditTownMoney(world)).toEqual(moneyBefore);
    expect(eventsSince(bob, "trade", bobMark)).toHaveLength(0);
    const bonds = world.getComponent(r01.eid, ResidentVisitorBonds) as any;
    expect(bonds.edges[0]).toMatchObject({ visitorKey: "alice", gifts: 1 });
    const memory = world.getComponent(r01.eid, ResidentMemory) as any;
    expect(
      memory.memories.some(
        (entry: any) =>
          entry.kind === "help" &&
          typeof entry.summary === "string" &&
          entry.summary.includes("alice") &&
          entry.summary.includes("面包"),
      ),
    ).toBe(true);
    expect((world.getComponent(r01.eid, Emotions) as any).joy).toBeGreaterThanOrEqual(joyBefore);
    expect((world.getComponent(worldEid, TownStats) as any).visitorGifts).toBe(1);
    assertConserved(world, worldEid);

    // Gift failure cases leave state untouched.
    const profileBeforeFail = JSON.stringify(world.getComponent(aliceEid, VisitorProfile));
    const pantryBeforeFail = JSON.stringify(
      cloneEconomy(world.getComponent(worldEid, TownEconomy)!).households[r01.info.homeId],
    );
    // Not enough items.
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    runCommand(server, alice, 1206, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 2,
      residentId: "r01",
    });
    expect(lastEvent(alice, "trade")).toMatchObject({
      ok: false,
      reason: "insufficient_items",
    });
    // Sleeping resident.
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    setResidentState(world, r01.eid, { activity: "sleeping", goal: "sleep" });
    runCommand(server, alice, 1208, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "sleeping" });
    // Too far.
    makeResidentAvailable(world, r01, plaza.x + 8, plaza.y);
    runCommand(server, alice, 1210, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "too_far" });
    // Indoor mismatch: resident inside tavern, visitor outside.
    makeResidentIndoor(world, r01, "tavern");
    runCommand(server, alice, 1212, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: false, reason: "resident_indoors" });
    expect(JSON.stringify(world.getComponent(aliceEid, VisitorProfile))).toBe(profileBeforeFail);
    expect(
      JSON.stringify(cloneEconomy(world.getComponent(worldEid, TownEconomy)!).households[r01.info.homeId]),
    ).toBe(pantryBeforeFail);

    // Indoor gift works at tavern after entering; giver interaction requires same building.
    const tavernDoor = doorCenter("tavern");
    placeVisitor(world, aliceEid, tavernDoor.x, tavernDoor.y);
    runCommand(server, alice, 1214, "enter", { buildingId: "tavern" });
    makeResidentIndoor(world, r01, "tavern");
    runCommand(server, alice, 1215, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true, action: "gift", qty: 1 });
    expect((world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent).inventory).toEqual({});
  });
});

describe("town interaction: quests", () => {
  it("generates deterministic daily offers and lists/accepts at the plaza board or near the giver", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const bob = new FakeConnection("bob-conn");
    const welcome = join(server, alice, "alice");
    join(server, bob, "bob");
    server.step();
    const aliceEid = welcome.entityId as number;
    const rows = residentRows(world);
    const sim = createTownSim(SEED, MAP, { residents: 12, wildlife: 0, domestic: 0 });

    // Pure offer generation is deterministic and bounded.
    const offersA = buildQuestOffers(world, sim, "alice", 1, 0);
    const offersB = buildQuestOffers(world, sim, "alice", 1, 0);
    expect(offersA).toEqual(offersB);
    expect(offersA).toHaveLength(3);
    expect(new Set(offersA.map((o) => o.templateId)).size).toBe(3);
    for (const row of offersA) {
      expect(rows.some((r) => r.info.id === row.giverId)).toBe(true);
      expect(row.rewardCoins).toBeGreaterThan(0);
      expect(row.rewardStanding).toBeGreaterThan(0);
      expect(row.target).toBeGreaterThanOrEqual(1);
      expect(row.title.length).toBeGreaterThan(0);
      expect(row.description.length).toBeGreaterThan(0);
    }
    expect(buildQuestOffers(world, sim, "alice", 2, 0)).not.toEqual(offersA);
    expect(buildQuestOffers(world, sim, "bob", 1, 0)).not.toEqual(offersA);

    // Cooldown on quest commands; list is scoped.
    const bobMark = eventCount(bob);
    let mark = eventCount(alice);
    runCommand(server, alice, 1200, "quest", { action: "list" });
    const list = lastEvent(alice, "quest", mark);
    expect(list).toMatchObject({ action: "list", ok: true, active: [], completedCount: 0 });
    expect(list.offers).toHaveLength(3);
    expect(eventsSince(bob, "quest", bobMark)).toHaveLength(0);
    const first = list.offers[0] as QuestOffer;
    runCommand(server, alice, 1201, "quest", { action: "accept", questId: first.id });
    const accepted = lastEvent(alice, "quest");
    expect(accepted).toMatchObject({
      action: "accept",
      ok: true,
      activeCount: 1,
      quest: { id: first.id, templateId: first.templateId, progress: 0 },
    });
    const quests = world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent;
    expect(quests.active).toHaveLength(1);
    expect(quests.offers).toHaveLength(2);
    expect(world.getComponent(worldEid, TownStats)!.visitorQuestsAccepted).toBe(1);

    // Duplicate / unknown offers.
    runCommand(server, alice, 1202, "quest", { action: "accept", questId: first.id });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "already_active" });
    runCommand(server, alice, 1203, "quest", { action: "accept", questId: "nope" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "unknown_offer" });

    // Accept away from board and giver is rejected.
    placeVisitor(world, aliceEid, 5.5, 5.5);
    const second = quests.offers[0]!;
    makeResidentAvailable(world, residentRow(world, second.giverId), 6.5, 5.5);
    // Far from giver (set giver far) and not on plaza.
    makeResidentAvailable(world, residentRow(world, second.giverId), 20.5, 20.5);
    mark = eventCount(alice);
    runCommand(server, alice, 1204, "quest", { action: "accept", questId: second.id });
    expect(lastEvent(alice, "quest", mark)).toMatchObject({ ok: false, reason: "too_far" });
    // Near giver (outdoors within 4 tiles) works.
    makeResidentAvailable(world, residentRow(world, second.giverId), 7.5, 5.5);
    runCommand(server, alice, 1205, "quest", { action: "accept", questId: second.id });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: true, action: "accept", activeCount: 2 });
    // Abandon works and frees a slot.
    runCommand(server, alice, 1206, "quest", { action: "abandon", questId: second.id });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: true, action: "abandon", activeCount: 1 });
    runCommand(server, alice, 1207, "quest", { action: "abandon", questId: second.id });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "not_active" });
    assertConserved(world, worldEid);
  });

  it("progresses meet_residents/visit_places/town_tour through talk and enter, then turns in near giver", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const welcome = join(server, alice, "alice");
    server.step();
    const aliceEid = welcome.entityId as number;
    const r01 = residentRow(world, "r01");
    const r02 = residentRow(world, "r02");
    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
    setOffers(world, worldEid, aliceEid, [
      offer({
        id: "q-meet",
        templateId: "meet_residents",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 2,
        rewardCoins: 8,
        rewardStanding: 3,
      }),
      offer({
        id: "q-visit",
        templateId: "visit_places",
        giverId: r02.info.id,
        giverName: r02.info.name,
        target: 2,
        rewardCoins: 7,
        rewardStanding: 3,
      }),
      offer({
        id: "q-tour",
        templateId: "town_tour",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 3,
        rewardCoins: 8,
        rewardStanding: 4,
      }),
    ]);
    runCommand(server, alice, 1200, "quest", { action: "accept", questId: "q-meet" });
    runCommand(server, alice, 1201, "quest", { action: "accept", questId: "q-visit" });
    runCommand(server, alice, 1202, "quest", { action: "accept", questId: "q-tour" });

    // Talk to 2 distinct residents -> meet_residents ready.
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    let mark = eventCount(alice);
    runCommand(server, alice, 1204, "talk", { residentId: "r01", topic: "greet" });
    expect(eventsSince(alice, "quest", mark).at(-1)?.payload).toMatchObject({
      action: "progress",
      questId: "q-meet",
      progress: 1,
      target: 2,
      ready: false,
    });
    makeResidentAvailable(world, r02, plaza.x + 0.5, plaza.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1206, "talk", { residentId: "r02", topic: "town" });
    const meetProgress = eventsSince(alice, "quest", mark).find(
      (event) => event.payload?.questId === "q-meet",
    )?.payload;
    expect(meetProgress).toMatchObject({ progress: 2, target: 2, ready: true });
    // Duplicate talk to same resident does not increase distinct progress (after cooldown).
    makeResidentAvailable(world, r02, plaza.x + 0.5, plaza.y);
    runCommand(server, alice, 1226, "talk", { residentId: "r02" });

    // Enter tavern and library -> visit_places ready (2); town_tour progress 2/3.
    const tavernDoor = doorCenter("tavern");
    placeVisitor(world, aliceEid, tavernDoor.x, tavernDoor.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1228, "enter", { buildingId: "tavern" });
    // Enter emits interior + quest progress events; verify progress 1 on both visit quests.
    const afterTavern = eventsSince(alice, "quest", mark).map((e) => e.payload);
    expect(
      afterTavern.find((p: any) => p.questId === "q-visit"),
    ).toMatchObject({ action: "progress", progress: 1, target: 2, ready: false });
    expect(
      afterTavern.find((p: any) => p.questId === "q-tour"),
    ).toMatchObject({ action: "progress", progress: 1, target: 3, ready: false });
    runCommand(server, alice, 1229, "exit", {});
    const libraryDoor = doorCenter("library");
    placeVisitor(world, aliceEid, libraryDoor.x, libraryDoor.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1230, "enter", { buildingId: "library" });
    const afterLibrary = eventsSince(alice, "quest", mark).map((e) => e.payload);
    expect(
      afterLibrary.find((p: any) => p.questId === "q-visit"),
    ).toMatchObject({ progress: 2, target: 2, ready: true });
    expect(
      afterLibrary.find((p: any) => p.questId === "q-tour"),
    ).toMatchObject({ progress: 2, target: 3, ready: false });
    // Re-entering same building does not advance distinct visit quests.
    runCommand(server, alice, 1231, "exit", {});
    placeVisitor(world, aliceEid, libraryDoor.x, libraryDoor.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1232, "enter", { buildingId: "library" });
    expect(eventsSince(alice, "quest", mark)).toHaveLength(0);
    runCommand(server, alice, 1233, "exit", {});

    // Turn in visit quest near giver r02 outdoors.
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r02, plaza.x + 1, plaza.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1235, "quest", { action: "turnin", questId: "q-visit" });
    const turnin = lastEvent(alice, "quest", mark);
    expect(turnin).toMatchObject({
      action: "turnin",
      ok: true,
      quest: { id: "q-visit" },
      rewardStanding: 3,
      paidCoins: 7,
      activeCount: 2,
    });
    expect(turnin.paidByGiver + turnin.paidByTreasury).toBe(7);
    const profile = world.getComponent(aliceEid, VisitorProfile) as VisitorProfileComponent;
    expect(profile.questsCompleted).toBe(1);
    expect(profile.wallet).toBe(VISITOR_INITIAL_WALLET + 7);
    expect((world.getComponent(worldEid, TownStats) as any).visitorQuestsCompleted).toBe(1);
    assertConserved(world, worldEid);

    // Turn-in validation: not_complete, too_far, sleeping, resident_not_here.
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 1, plaza.y);
    runCommand(server, alice, 1237, "quest", { action: "turnin", questId: "q-tour" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "not_complete" });
    // Complete town_tour by entering clinic (open at noon).
    const clinicDoor = doorCenter("clinic");
    placeVisitor(world, aliceEid, clinicDoor.x, clinicDoor.y);
    runCommand(server, alice, 1238, "enter", { buildingId: "clinic" });
    runCommand(server, alice, 1239, "exit", {});
    // Now ready; too far.
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 8, plaza.y);
    runCommand(server, alice, 1241, "quest", { action: "turnin", questId: "q-tour" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "too_far" });
    // Sleeping.
    makeResidentAvailable(world, r01, plaza.x + 1, plaza.y);
    setResidentState(world, r01.eid, { activity: "sleeping", goal: "sleep" });
    runCommand(server, alice, 1243, "quest", { action: "turnin", questId: "q-tour" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "sleeping" });
    // Visitor indoors while giver outdoors => resident_not_here.
    const tavernAgain = doorCenter("tavern");
    placeVisitor(world, aliceEid, tavernAgain.x, tavernAgain.y);
    runCommand(server, alice, 1244, "enter", { buildingId: "tavern" });
    makeResidentAvailable(world, r01, tavernAgain.x + 0.5, tavernAgain.y);
    runCommand(server, alice, 1245, "quest", { action: "turnin", questId: "q-tour" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: false, reason: "resident_not_here" });
    // Indoors same building allowed.
    makeResidentIndoor(world, r01, "tavern");
    runCommand(server, alice, 1247, "quest", { action: "turnin", questId: "q-tour" });
    expect(lastEvent(alice, "quest")).toMatchObject({
      ok: true,
      action: "turnin",
      quest: { id: "q-tour" },
    });
    assertConserved(world, worldEid);
  });

  it("progresses trade/gift/deliver quests and pays rewards from giver wallet first then treasury", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const welcome = join(server, alice, "alice");
    server.step();
    const aliceEid = welcome.entityId as number;
    const r01 = residentRow(world, "r01");
    const r02 = residentRow(world, "r02");
    patchEconomy(world, worldEid, (eco) => {
      eco.market.stock.grain = 10;
      eco.market.stock.vegetables = 10;
      eco.workplaces["shop"]!.stock.bread = 20;
    });
    // Give giver enough? We want giver wallet to pay first, then test treasury fallback on a second quest.
    const giverEcon = world.getComponent(r01.eid, ResidentEconomy)!;
    const giverWallet = giverEcon.wallet;
    setOffers(world, worldEid, aliceEid, [
      offer({
        id: "q-deliver",
        templateId: "deliver_goods",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 1,
        goodId: "bread",
        rewardCoins: 5,
        rewardStanding: 4,
      }),
      offer({
        id: "q-gift",
        templateId: "gift_resident",
        giverId: r02.info.id,
        giverName: r02.info.name,
        target: 1,
        rewardCoins: 4,
        rewardStanding: 3,
      }),
      offer({
        id: "q-farmer",
        templateId: "help_farmer",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 2,
        rewardCoins: 6,
        rewardStanding: 4,
      }),
    ]);
    runCommand(server, alice, 1200, "quest", { action: "accept", questId: "q-deliver" });
    runCommand(server, alice, 1201, "quest", { action: "accept", questId: "q-gift" });
    runCommand(server, alice, 1202, "quest", { action: "accept", questId: "q-farmer" });

    // Buy bread at shop, then gift it to r01 -> advances deliver_goods + gift_resident.
    const shopDoor = doorCenter("shop");
    placeVisitor(world, aliceEid, shopDoor.x, shopDoor.y);
    runCommand(server, alice, 1204, "enter", { buildingId: "shop" });
    runCommand(server, alice, 1205, "trade", { action: "buy", goodId: "bread", qty: 1 });
    expect(lastEvent(alice, "trade")).toMatchObject({ ok: true, goodId: "bread" });
    runCommand(server, alice, 1206, "exit", {});
    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    let mark = eventCount(alice);
    runCommand(server, alice, 1208, "trade", {
      action: "gift",
      goodId: "bread",
      qty: 1,
      residentId: "r01",
    });
    const giftProgress = eventsSince(alice, "quest", mark).map((e) => e.payload);
    expect(giftProgress.find((p: any) => p.questId === "q-deliver")).toMatchObject({
      progress: 1,
      target: 1,
      ready: true,
    });
    expect(giftProgress.find((p: any) => p.questId === "q-gift")).toMatchObject({
      progress: 1,
      target: 1,
      ready: true,
    });

    // Turn in deliver_goods: giver pays if able, remainder treasury; conserved.
    makeResidentAvailable(world, r01, plaza.x + 0.5, plaza.y);
    const giverBefore = (world.getComponent(r01.eid, ResidentEconomy) as any).wallet;
    const treasuryBefore = cloneEconomy(world.getComponent(worldEid, TownEconomy)!).treasury;
    mark = eventCount(alice);
    runCommand(server, alice, 1210, "quest", { action: "turnin", questId: "q-deliver" });
    const paidGiver = Math.min(giverBefore, 5);
    const turnin = lastEvent(alice, "quest", mark);
    expect(turnin).toMatchObject({ ok: true, action: "turnin", paidCoins: 5 });
    expect(turnin.paidByGiver).toBe(paidGiver);
    expect(turnin.paidByTreasury).toBe(5 - paidGiver);
    expect((world.getComponent(r01.eid, ResidentEconomy) as any).wallet).toBe(giverBefore - paidGiver);
    expect(cloneEconomy(world.getComponent(worldEid, TownEconomy)!).treasury).toBe(
      treasuryBefore - (5 - paidGiver),
    );
    assertConserved(world, worldEid);
    expect(giverWallet).toBeGreaterThanOrEqual(0);

    // Turn in gift_resident: drain giver r02 wallet to treasury so treasury covers the full reward.
    drainResidentWallet(world, worldEid, r02.eid);
    placeVisitor(world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(world, r02, plaza.x + 0.5, plaza.y);
    mark = eventCount(alice);
    runCommand(server, alice, 1212, "quest", { action: "turnin", questId: "q-gift" });
    const turnin2 = lastEvent(alice, "quest", mark);
    expect(turnin2).toMatchObject({
      ok: true,
      paidCoins: 4,
      paidByGiver: 0,
      paidByTreasury: 4,
    });
    assertConserved(world, worldEid);

    // help_farmer + market_trade via market buy/sell grain/vegetables.
    // Accept the new offer at the plaza board before moving into the market.
    setOffers(world, worldEid, aliceEid, [
      offer({
        id: "q-trade2",
        templateId: "market_trade",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 4,
        rewardCoins: 3,
        rewardStanding: 3,
      }),
    ]);
    runCommand(server, alice, 1213, "quest", { action: "accept", questId: "q-trade2" });
    expect(lastEvent(alice, "quest")).toMatchObject({ ok: true, action: "accept" });
    const marketDoor = doorCenter("market");
    placeVisitor(world, aliceEid, marketDoor.x, marketDoor.y);
    runCommand(server, alice, 1214, "enter", { buildingId: "market" });
    mark = eventCount(alice);
    runCommand(server, alice, 1216, "trade", { action: "buy", goodId: "grain", qty: 2 });
    const buyProgress = eventsSince(alice, "quest", mark).map((e) => e.payload);
    expect(buyProgress.find((p: any) => p.questId === "q-farmer")).toBeUndefined();
    expect(buyProgress.find((p: any) => p.questId === "q-trade2")).toMatchObject({
      progress: 2,
      target: 4,
      ready: false,
    });
    mark = eventCount(alice);
    runCommand(server, alice, 1218, "trade", { action: "sell", goodId: "grain", qty: 2 });
    const sellProgress = eventsSince(alice, "quest", mark).map((e) => e.payload);
    expect(sellProgress.find((p: any) => p.questId === "q-farmer")).toMatchObject({
      progress: 2,
      target: 2,
      ready: true,
    });
    expect(sellProgress.find((p: any) => p.questId === "q-trade2")).toMatchObject({
      progress: 4,
      target: 4,
      ready: true,
    });
    assertConserved(world, worldEid);
  });

  it("enforces max active quests, regenerates offers on a new day and preserves active quests", () => {
    const { server, world, worldEid } = makeServer();
    const alice = new FakeConnection("alice-conn");
    const welcome = join(server, alice, "alice");
    server.step();
    const aliceEid = welcome.entityId as number;
    const rows = residentRows(world);
    setOffers(world, worldEid, aliceEid, [
      offer({ id: "q1", templateId: "visit_places", giverId: rows[0]!.info.id, giverName: rows[0]!.info.name, target: 2 }),
      offer({ id: "q2", templateId: "meet_residents", giverId: rows[1]!.info.id, giverName: rows[1]!.info.name, target: 2 }),
      offer({ id: "q3", templateId: "gift_resident", giverId: rows[2]!.info.id, giverName: rows[2]!.info.name, target: 1 }),
    ]);
    runCommand(server, alice, 1200, "quest", { action: "accept", questId: "q1" });
    runCommand(server, alice, 1201, "quest", { action: "accept", questId: "q2" });
    runCommand(server, alice, 1202, "quest", { action: "accept", questId: "q3" });
    let quests = world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent;
    expect(quests.active).toHaveLength(3);
    expect(quests.offers).toHaveLength(0);

    // New day generates fresh deterministic offers; active quests persist; cap rejects 4th.
    const day2Tick = TOWN_TICKS_PER_DAY + 1200;
    let mark = eventCount(alice);
    runCommand(server, alice, day2Tick, "quest", { action: "list" });
    const list2 = lastEvent(alice, "quest", mark);
    expect(list2.ok).toBe(true);
    expect(list2.offers).toHaveLength(3);
    expect(list2.active).toHaveLength(3);
    quests = world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent;
    const nextOffer = quests.offers[0]!;
    mark = eventCount(alice);
    runCommand(server, alice, day2Tick + 1, "quest", { action: "accept", questId: nextOffer.id });
    expect(lastEvent(alice, "quest", mark)).toMatchObject({
      ok: false,
      reason: "too_many_active",
    });
    // State/day persisted in the response.
    expect(list2.offers[0]).toMatchObject({ id: nextOffer.id, day: 2 });
  });
});

describe("town interaction: persistence, determinism, offline and lab", () => {
  it("restores mid-quest/trade/interior state, resumes the same visitor and continues deterministically", () => {
    const first = makeServer(12, "town-interaction-restore");
    const alice = new FakeConnection("alice-conn");
    const welcome = join(first.server, alice, "alice");
    const aliceEid = welcome.entityId as number;
    first.server.step();
    const r01 = residentRow(first.world, "r01");
    const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
    setOffers(first.world, first.worldEid, aliceEid, [
      offer({
        id: "q-restore",
        templateId: "deliver_goods",
        giverId: r01.info.id,
        giverName: r01.info.name,
        target: 1,
        goodId: "bread",
        rewardCoins: 5,
        rewardStanding: 4,
      }),
    ]);
    runCommand(first.server, alice, 1200, "quest", { action: "accept", questId: "q-restore" });
    placeVisitor(first.world, aliceEid, plaza.x, plaza.y);
    makeResidentAvailable(first.world, r01, plaza.x + 0.5, plaza.y);
    runCommand(first.server, alice, 1202, "talk", { residentId: "r01", topic: "work" });
    const shopDoor = doorCenter("shop");
    placeVisitor(first.world, aliceEid, shopDoor.x, shopDoor.y);
    runCommand(first.server, alice, 1203, "enter", { buildingId: "shop" });
    runCommand(first.server, alice, 1204, "trade", { action: "buy", goodId: "bread", qty: 1 });
    expect(first.world.getComponent(aliceEid, VisitorIndoor)).toMatchObject({ buildingId: "shop" });
    expect(first.world.getComponent(aliceEid, VisitorProfile)).toMatchObject({
      wallet: VISITOR_INITIAL_WALLET - 3,
      inventory: { bread: 1 },
      talks: 1,
    });
    expect((first.world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent).active).toHaveLength(1);
    expect(first.world.hasComponent(r01.eid, ResidentVisitorBonds)).toBe(true);
    const snapshot = serializeWorld(first.world, {
      worldId: "town-interaction-restore",
      gameId: "town",
    });
    const restore = () => {
      const server = new WorldServer({
        game: createTownGame({ seed: SEED, residentCount: 12, ...NO_ANIMALS }),
        worldId: "town-interaction-restore",
        tickRate: 20,
        viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
        snapshot: JSON.parse(JSON.stringify(snapshot)),
        logger: silentLogger(),
      });
      return { server, world: server.world, worldEid: server.world.findByKind("world")[0]! };
    };
    const restoredA = restore();
    const restoredB = restore();
    expect(restoredA.world.getComponent(aliceEid, VisitorProfile)).toEqual(
      first.world.getComponent(aliceEid, VisitorProfile),
    );
    expect(restoredA.world.getComponent(aliceEid, VisitorQuests)).toEqual(
      first.world.getComponent(aliceEid, VisitorQuests),
    );
    expect(restoredA.world.getComponent(aliceEid, VisitorIndoor)).toEqual(
      first.world.getComponent(aliceEid, VisitorIndoor),
    );
    expect(restoredA.world.getComponent(r01.eid, ResidentVisitorBonds)).toEqual(
      first.world.getComponent(r01.eid, ResidentVisitorBonds),
    );
    expect(auditTownMoney(restoredA.world)!.conserved).toBe(true);

    // Reconnect resumes the same visitor and wallet/inventory/quests/bonds.
    const connA = new FakeConnection("alice-restored-a");
    const connB = new FakeConnection("alice-restored-b");
    expect(join(restoredA.server, connA, "alice").entityId).toBe(aliceEid);
    expect(join(restoredB.server, connB, "alice").entityId).toBe(aliceEid);
    // Identical continuation command sequence on both restored copies.
    const runContinuation = (copy: typeof restoredA, conn: FakeConnection) => {
      runCommand(copy.server, conn, 1206, "trade", { action: "list" });
      runCommand(copy.server, conn, 1207, "exit", {});
      const door = doorCenter("shop");
      placeVisitor(copy.world, aliceEid, door.x, door.y);
      makeResidentAvailable(copy.world, residentRow(copy.world, "r01"), door.x + 0.5, door.y);
      runCommand(copy.server, conn, 1209, "trade", {
        action: "gift",
        goodId: "bread",
        qty: 1,
        residentId: r01.info.id,
      });
      return serializeWorld(copy.world, {
        worldId: "town-interaction-restore",
        gameId: "town",
      });
    };
    const snapA = runContinuation(restoredA, connA);
    const snapB = runContinuation(restoredB, connB);
    expect(snapA.entities).toEqual(snapB.entities);
    expect(snapA.tick).toBe(snapB.tick);
    // Gift completed the restored deliver quest (progress persisted).
    expect((restoredA.world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent).active[0]).toMatchObject({
      id: "q-restore",
      progress: 1,
      target: 1,
    });
    expect(auditTownMoney(restoredA.world)!.conserved).toBe(true);
  });

  it("is deterministic across fresh runs for identical scripted interaction", () => {
    const run = () => {
      const ctx = makeServer(12, "town-interaction-det");
      const alice = new FakeConnection("alice-conn");
      const welcome = join(ctx.server, alice, "alice");
      ctx.server.step();
      const aliceEid = welcome.entityId as number;
      const r01 = residentRow(ctx.world, "r01");
      const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
      placeVisitor(ctx.world, aliceEid, plaza.x, plaza.y);
      makeResidentAvailable(ctx.world, r01, plaza.x + 0.5, plaza.y, "working");
      runCommand(ctx.server, alice, 1200, "talk", { residentId: "r01", topic: "work" });
      makeResidentAvailable(ctx.world, r01, plaza.x + 0.5, plaza.y, "working");
      runCommand(ctx.server, alice, 1220, "talk", { residentId: "r01", topic: "mood" });
      runCommand(ctx.server, alice, 1221, "quest", { action: "list" });
      const offers = (ctx.world.getComponent(aliceEid, VisitorQuests) as VisitorQuestsComponent).offers;
      runCommand(ctx.server, alice, 1222, "quest", { action: "accept", questId: offers[0]!.id });
      runCommand(ctx.server, alice, 1223, "trade", { action: "list" });
      const dialogue = eventsSince(alice, "dialogue")
        .filter((e) => e.payload?.ok === true)
        .map((e) => e.payload);
      const snapshot = serializeWorld(ctx.world, {
        worldId: "town-interaction-det",
        gameId: "town",
      });
      return { snapshot, dialogue, offers };
    };
    const a = run();
    const b = run();
    expect(a.snapshot.entities).toEqual(b.snapshot.entities);
    expect(a.snapshot.tick).toBe(b.snapshot.tick);
    expect(a.dialogue).toEqual(b.dialogue);
    expect(a.offers).toEqual(b.offers);
    expect(new Set(a.dialogue.map((d: any) => d.text)).size).toBeGreaterThan(1);
    for (const row of a.dialogue) {
      expect(typeof row.text).toBe("string");
      expect(row.text.length).toBeLessThanOrEqual(240);
      expect(row.text).toContain(r01Name(a.snapshot));
    }
  });

  it("preserves visitor profiles/quests and decays bonds a small bounded amount offline (deterministic, conserved)", () => {
    const build = () => {
      const ctx = makeServer(12, "town-interaction-offline");
      const alice = new FakeConnection("alice-conn");
      const welcome = join(ctx.server, alice, "alice");
      ctx.server.step();
      const aliceEid = welcome.entityId as number;
      const r01 = residentRow(ctx.world, "r01");
      const plaza = { x: MAP.spawn.x + 0.5, y: MAP.spawn.y + 0.5 };
      placeVisitor(ctx.world, aliceEid, plaza.x, plaza.y);
      makeResidentAvailable(ctx.world, r01, plaza.x + 0.5, plaza.y);
      runCommand(ctx.server, alice, 1200, "talk", { residentId: "r01", topic: "family" });
      setOffers(ctx.world, ctx.worldEid, aliceEid, [
        offer({
          id: "q-off",
          templateId: "meet_residents",
          giverId: r01.info.id,
          giverName: r01.info.name,
          target: 2,
          rewardCoins: 6,
        }),
      ]);
      runCommand(ctx.server, alice, 1201, "quest", { action: "accept", questId: "q-off" });
      return { ...ctx, aliceEid, r01 };
    };
    const a = build();
    const b = build();
    const profileBefore = JSON.stringify(a.world.getComponent(a.aliceEid, VisitorProfile));
    const questsBefore = JSON.stringify(a.world.getComponent(a.aliceEid, VisitorQuests));
    const statsBefore = JSON.stringify(a.world.getComponent(a.worldEid, TownStats));
    const bondsBefore = a.world.getComponent(a.r01.eid, ResidentVisitorBonds) as any;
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
    runOffline(a, 30);
    runOffline(b, 30);
    expect(JSON.stringify(a.world.getComponent(a.aliceEid, VisitorProfile))).toBe(profileBefore);
    expect(JSON.stringify(a.world.getComponent(a.aliceEid, VisitorQuests))).toBe(questsBefore);
    expect(JSON.stringify(a.world.getComponent(a.worldEid, TownStats))).toBe(statsBefore);
    const bondsAfterA = a.world.getComponent(a.r01.eid, ResidentVisitorBonds) as any;
    const bondsAfterB = b.world.getComponent(b.r01.eid, ResidentVisitorBonds) as any;
    expect(bondsAfterA).toEqual(bondsAfterB);
    expect(bondsAfterA.edges[0].familiarity).toBeGreaterThanOrEqual(0);
    expect(bondsAfterA.edges[0].familiarity).toBeLessThan(bondsBefore.edges[0].familiarity);
    expect(bondsAfterA.edges[0].trust).toBeLessThanOrEqual(bondsBefore.edges[0].trust);
    expect(bondsAfterA.edges[0].affection).toBeLessThanOrEqual(bondsBefore.edges[0].affection);
    // Capped decay (14 days) regardless of 30-day offline jump, floored at 0.
    expect(bondsBefore.edges[0].familiarity - bondsAfterA.edges[0].familiarity).toBe(
      Math.min(14, bondsBefore.edges[0].familiarity),
    );
    expect(auditTownMoney(a.world)!.conserved).toBe(true);
    expect(a.world.getComponent(a.worldEid, TownStats)!.moneySupply).toBe(
      auditTownMoney(a.world)!.townMoney,
    );
  });

  it("stays healthy over a 30-day lab run (constants, conservation incl. visitor wallets, invariants, bounded size/perf)", () => {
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
    expect(summary.invariants.invalidInteraction).toBe(0);
    expect(summary.economy.conserved).toBe(true);
    expect(summary.economy.accounts.visitors).toBe(VISITOR_INITIAL_WALLET);
    expect(summary.interaction).toEqual({
      visitors: 1,
      visitorWallets: VISITOR_INITIAL_WALLET,
      inventoryUnits: 0,
      bonds: 0,
      activeQuests: 0,
      offers: 0,
    });
    expect(summary.stats.visitorTalks).toBe(0);
    expect(summary.stats.visitorTrades).toBe(0);
    expect(summary.stats.visitorGifts).toBe(0);
    expect(summary.stats.visitorQuestsAccepted).toBe(0);
    expect(summary.stats.visitorQuestsCompleted).toBe(0);
    expect(summary.stats.visitorCoinsSpent).toBe(0);
    expect(summary.stats.visitorCoinsEarned).toBe(0);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
    expect(summary.snapshotBytes).toBeLessThan(350_000);
    expect(summary.msPerTick).toBeLessThan(10);
    expect(result.dayMetrics.at(-1)!.interaction.visitors).toBe(1);
  }, 120_000);
});

// Small helper used by the determinism test to avoid capturing full resident rows.
function r01Name(snapshot: { entities: Array<{ components: Record<string, any> }> }): string {
  for (const entity of snapshot.entities) {
    const info = entity.components.ResidentInfo;
    if (info?.id === "r01") return info.name as string;
  }
  return "";
}


