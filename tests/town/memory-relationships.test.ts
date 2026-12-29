import { describe, expect, it } from "vitest";
import { silentLogger } from "../../src/core/logger.js";
import { serializeWorld } from "../../src/persistence/snapshot.js";
import { WorldServer } from "../../src/server/world-server.js";
import { runTownSim } from "../../scripts/town-sim.js";
import {
  DEFAULT_TOWN_SEED,
  Emotions,
  MEMORY_MAX_ENTRIES,
  RELATIONSHIP_MAX_EDGES,
  ROLE_PRIMARY_SKILL,
  ResidentFamily,
  ResidentGenome,
  ResidentInfo,
  ResidentLifecycle,
  ResidentMemory,
  ResidentMotion,
  ResidentNeeds,
  ResidentPreferences,
  ResidentRelationships,
  ResidentSkills,
  ResidentState,
  SKILL_IDS,
  TOWN_AI_SYSTEM_PROMPT,
  TOWN_DEFAULT_VIEW_RADIUS,
  TOWN_TICKS_PER_DAY,
  TownStats,
  advanceTownOffline,
  addMemoryToComponent,
  applyRelationshipDelta,
  applySkillProgress,
  buildInitialRelationships,
  buildObservation,
  classifyRelationship,
  createTownGame,
  createTownSim,
  decayMemoryComponent,
  decayRelationshipsComponent,
  emptyResidentMemory,
  emptyResidentSkills,
  ensureResidentMotion,
  evaluateSocialEncounter,
  founderResidentGenome,
  founderResidentSkills,
  generateTownMap,
  handleResidentMarriageHook,
  importantMemories,
  learningRateMultiplier,
  makeHumanPregnancy,
  memoriesAboutPlace,
  memoriesAboutResident,
  memoryEmotionDelta,
  memoryPersonBias,
  memoryPlaceBias,
  memorySummaryLine,
  negativeMemories,
  newbornResidentSkills,
  offlineAgeMemory,
  offlineAgeRelationships,
  offlineAgeSkills,
  planResidents,
  positiveMemories,
  recentMemories,
  recordResidentMemory,
  residentPlaceWeight,
  skillLevel,
  skillPracticePerTick,
  topMemoriesForRecall,
  topSkills,
  updateResidentEmotions,
  updateResidentRelationship,
  type ResidentInfoComponent,
  type ResidentMemoryComponent,
  type ResidentPreferencesComponent,
  type ResidentRelationshipsComponent,
  type TownGameOptions,
} from "../../games/town/index.js";

function makeWorld(options: TownGameOptions = {}) {
  const game = createTownGame({
    seed: options.seed ?? DEFAULT_TOWN_SEED,
    residentCount: options.residentCount ?? 12,
    wildlifeCount: options.wildlifeCount ?? 0,
    domesticCount: options.domesticCount ?? 0,
  });
  const server = new WorldServer({
    game,
    worldId: "town-memory-test",
    tickRate: 20,
    viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
    logger: silentLogger(),
  });
  const world = server.world;
  const worldEid = world.findByKind("world")[0]!;
  return { game, server, world, worldEid };
}

function findResident(
  world: any,
  predicate: (info: ResidentInfoComponent, eid: number) => boolean,
): { eid: number; info: ResidentInfoComponent } {
  for (const eid of world.query(ResidentInfo) as number[]) {
    const info = world.getComponent(eid, ResidentInfo) as ResidentInfoComponent;
    if (predicate(info, eid)) return { eid, info };
  }
  throw new Error("resident not found");
}

function residentByRole(world: any, role: string) {
  return findResident(world, (info) => info.role === role);
}

describe("resident long-term memory", () => {
  it("records, consolidates, bounds, forgets, retrieves, biases and restores episodic memories", () => {
    const { world, worldEid } = makeWorld({ residentCount: 8 });
    const { eid, info } = findResident(world, (i) => i.id === "r01");

    // Similar events within the consolidation window merge and refresh importance.
    recordResidentMemory(world, eid, {
      tick: 10,
      kind: "social",
      importance: 24,
      valence: 20,
      placeId: "tavern",
      residentIds: ["r02"],
    });
    recordResidentMemory(world, eid, {
      tick: 50,
      kind: "social",
      importance: 25,
      valence: 30,
      placeId: "tavern",
      residentIds: ["r02"],
    });
    const merged = world.getComponent(eid, ResidentMemory)!;
    expect(merged.memories).toHaveLength(1);
    expect(merged.memories[0]!.tick).toBe(50);
    expect(merged.memories[0]!.importance).toBe(27);
    expect(merged.memories[0]!.valence).toBe(26);
    expect(world.getComponent(worldEid, TownStats)!.memoriesRecorded).toBe(2);

    // Bounded capacity with retention priority for salient memories.
    let current: ResidentMemoryComponent = emptyResidentMemory(1);
    for (let i = 0; i < 30; i += 1) {
      current = addMemoryToComponent(
        current,
        {
          tick: i * 10,
          kind: i === 0 ? "death" : "work",
          importance: i === 0 ? 95 : 10 + (i % 10),
          valence: i === 0 ? -80 : 5,
          placeId: `place-${i}`,
        },
        400,
      ).memory;
    }
    expect(current.memories.length).toBe(MEMORY_MAX_ENTRIES);
    expect(current.memories.some((entry) => entry.kind === "death" && entry.importance === 95)).toBe(true);

    // Daily forgetting decays low-importance old memories to zero and drops them.
    const low = addMemoryToComponent(
      emptyResidentMemory(1),
      { tick: 0, kind: "meal", importance: 5, valence: 5, placeId: "bakery" },
      0,
    ).memory;
    const decayed = decayMemoryComponent(low, 4, 4 * TOWN_TICKS_PER_DAY);
    expect(decayed.memory.memories[0]!.importance).toBeLessThan(5);
    const muchLater = decayMemoryComponent(decayed.memory, 10, 10 * TOWN_TICKS_PER_DAY);
    expect(muchLater.memory.memories).toHaveLength(0);
    expect(muchLater.forgotten).toBe(1);

    // Retrieval and bias helpers.
    const retrieval: ResidentMemoryComponent = {
      lastDecayDay: 1,
      memories: [
        { tick: 100, kind: "social", importance: 20, valence: 30, placeId: "plaza", residentIds: ["r02"] },
        { tick: 500, kind: "conflict", importance: 60, valence: -55, placeId: "tavern", residentIds: ["r03"] },
        { tick: 200, kind: "birth", importance: 70, valence: 70, placeId: "home-01", residentIds: ["r04"] },
        { tick: 300, kind: "meal", importance: 15, valence: 10, placeId: "tavern" },
      ],
    };
    expect(recentMemories(retrieval, 2).map((m) => m.kind)).toEqual(["conflict", "meal"]);
    expect(importantMemories(retrieval, 1)[0]!.kind).toBe("birth");
    expect(topMemoriesForRecall(retrieval, 600, 1)[0]!.kind).toBe("birth");
    expect(positiveMemories(retrieval, 1)[0]!.kind).toBe("birth");
    expect(negativeMemories(retrieval, 1)[0]!.kind).toBe("conflict");
    expect(memoriesAboutPlace(retrieval, "tavern", 4).map((m) => m.kind)).toEqual(["conflict", "meal"]);
    expect(memoriesAboutResident(retrieval, "r03", 1)[0]!.kind).toBe("conflict");
    expect(memoryPlaceBias(retrieval, "tavern", 600)).toBeLessThan(0);
    expect(memoryPlaceBias(retrieval, "home-01", 600)).toBeGreaterThan(0);
    expect(memoryPersonBias(retrieval, "r02", 600)).toBeGreaterThan(0);
    expect(memoryPersonBias(retrieval, "r03", 600)).toBeLessThan(0);
    expect(memorySummaryLine(retrieval.memories[2]!)).toContain("birth");
    const tint = memoryEmotionDelta(
      { lastDecayDay: 1, memories: [retrieval.memories[2]!] },
      600,
    );
    expect(tint.joy ?? 0).toBeGreaterThanOrEqual(1);
    const conflictTint = memoryEmotionDelta(
      { lastDecayDay: 1, memories: [retrieval.memories[1]!] },
      510,
    );
    expect(conflictTint.sadness ?? 0).toBeGreaterThanOrEqual(1);
    expect(conflictTint.anger ?? 0).toBeGreaterThanOrEqual(1);

    // Memory place bias feeds destination weight; rival presence penalizes.
    const prefs: ResidentPreferencesComponent = {
      favoriteSocialPlace: "plaza",
      favoriteLeisurePlace: "pond",
      favoriteMealVenue: "home",
      favoriteWeather: "clear",
      trait: "homebody",
      friends: [],
      emotionalSensitivity: 1,
    };
    const ctx = {
      kind: "leisure" as const,
      weather: "clear" as const,
      homePlaceId: "home-01",
    };
    const baseWeight = residentPlaceWeight("tavern", prefs, ctx);
    const biasMap = new Map<string, number>([["tavern", 0.8]]);
    expect(residentPlaceWeight("tavern", prefs, { ...ctx, memoryPlaceBias: biasMap })).toBeGreaterThan(
      baseWeight,
    );
    expect(
      residentPlaceWeight("tavern", prefs, { ...ctx, rivalPlaces: ["tavern"] }),
    ).toBeLessThan(baseWeight);

    // Snapshot/restore preserves memory component exactly.
    const snapshot = serializeWorld(world, { worldId: "memory-restore", gameId: "town" });
    const restored = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 8,
        wildlifeCount: 0,
        domesticCount: 0,
      }),
      worldId: "memory-restore",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    const rEid = findResident(restored.world, (i) => i.id === info.id).eid;
    expect(restored.world.getComponent(rEid, ResidentMemory)).toEqual(
      world.getComponent(eid, ResidentMemory),
    );
  });
});

describe("dynamic relationships", () => {
  it("initializes from friends/family/housemates/co-workers, classifies thresholds and caps edges", () => {
    const prefs = {
      favoriteSocialPlace: "plaza",
      favoriteLeisurePlace: "pond",
      favoriteMealVenue: "home",
      favoriteWeather: "clear",
      trait: "socialite" as const,
      friends: ["r02"],
      emotionalSensitivity: 1,
    };
    const roster = [
      { id: "r01", household: 1, workplaceId: "farm-field", role: "farmer" as const },
      { id: "r02", household: 2, workplaceId: "bakery", role: "baker" as const },
      { id: "r03", household: 1, workplaceId: null, role: "child" as const },
      { id: "r04", household: 3, workplaceId: null, role: "retiree" as const },
      { id: "r05", household: 4, workplaceId: "farm-field", role: "farmer" as const },
    ];
    const rel = buildInitialRelationships({
      info: { id: "r01", household: 1, workplaceId: "farm-field", role: "farmer" },
      prefs,
      family: { spouseId: "r04", parentIds: [], childrenIds: ["r03"] },
      roster,
      day: 1,
    });
    const byId = new Map(rel.edges.map((edge) => [edge.id, edge]));
    expect(byId.has("r02")).toBe(true);
    expect(byId.has("r03")).toBe(true);
    expect(byId.has("r04")).toBe(true);
    expect(byId.has("r05")).toBe(true);
    expect(classifyRelationship(byId.get("r02")!)).toBe("friend");
    expect(classifyRelationship(byId.get("r03")!)).toBe("friend");
    expect(classifyRelationship(byId.get("r04")!)).toBe("close_friend");
    expect(classifyRelationship(byId.get("r05")!)).toBe("acquaintance");
    expect(rel.edges.some((edge) => edge.id === "r01")).toBe(false);

    const edge = (patch: Partial<{ familiarity: number; trust: number; affection: number; conflict: number }>) => ({
      id: "x",
      familiarity: 20,
      trust: 20,
      affection: 20,
      conflict: 0,
      lastContactDay: 1,
      ...patch,
    });
    expect(classifyRelationship(edge({ familiarity: 5 }))).toBe("stranger");
    expect(classifyRelationship(edge({ familiarity: 20 }))).toBe("acquaintance");
    expect(classifyRelationship(edge({ familiarity: 40, trust: 45, affection: 56 }))).toBe("friend");
    expect(classifyRelationship(edge({ familiarity: 50, trust: 60, affection: 72 }))).toBe("close_friend");
    expect(classifyRelationship(edge({ familiarity: 60, trust: 80, affection: 90, conflict: 35 }))).toBe("rival");

    const capped = buildInitialRelationships({
      info: { id: "r01", household: 1, workplaceId: "farm-field", role: "farmer" },
      prefs: { friends: ["r02", "r03", "r04", "r05"] },
      family: { spouseId: "r06", parentIds: [], childrenIds: [] },
      roster: [
        { id: "r01", household: 1, workplaceId: "farm-field", role: "farmer" },
        ...["r02", "r03", "r04", "r05", "r06"].map((id) => ({
          id,
          household: 2,
          workplaceId: null,
          role: "retiree" as const,
        })),
      ],
      day: 1,
      maxEdges: 3,
    });
    expect(capped.edges).toHaveLength(3);
    expect(capped.edges.some((e) => e.id === "r06")).toBe(true);

    const { world } = makeWorld({ residentCount: 12 });
    for (const eid of world.query(ResidentInfo) as number[]) {
      const info = world.getComponent(eid, ResidentInfo)!;
      const residentPrefs = world.getComponent(eid, ResidentPreferences)!;
      const relationships = world.getComponent(eid, ResidentRelationships)!;
      expect(relationships.edges.length).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
      for (const friendId of residentPrefs.friends) {
        const friendEdge = relationships.edges.find((e) => e.id === friendId);
        expect(friendEdge, `${info.id} -> ${friendId}`).toBeDefined();
        expect(classifyRelationship(friendEdge!)).toBe("friend");
      }
      for (const otherEid of world.query(ResidentInfo) as number[]) {
        if (otherEid === eid) continue;
        const otherInfo = world.getComponent(otherEid, ResidentInfo)!;
        if (otherInfo.household === info.household) {
          expect(relationships.edges.some((e) => e.id === otherInfo.id)).toBe(true);
        }
      }
    }
  });

  it("updates edges from positive/negative interactions, forms friends/rivals, decays and prunes", () => {
    const { world, worldEid } = makeWorld({ residentCount: 8 });
    const a = findResident(world, (i) => i.id === "r01");
    const b = findResident(world, (i) => i.id === "r02");

    let outcome = updateResidentRelationship(
      world,
      a.eid,
      b.info.id,
      { familiarity: 16, trust: 12, affection: 8, conflict: 0 },
      1,
    )!;
    expect(outcome.formed).toBe(true);
    expect(outcome.newKind).toBe("acquaintance");
    expect(world.getComponent(worldEid, TownStats)!.relationshipEdgesFormed).toBeGreaterThanOrEqual(1);
    outcome = updateResidentRelationship(
      world,
      a.eid,
      b.info.id,
      { familiarity: 20, trust: 32, affection: 52, conflict: 0 },
      1,
    )!;
    expect(outcome.becameFriend).toBe(true);
    expect(outcome.newKind).toBe("friend");
    outcome = updateResidentRelationship(
      world,
      a.eid,
      b.info.id,
      { familiarity: 10, trust: 15, affection: 20, conflict: 0 },
      1,
    )!;
    expect(outcome.newKind).toBe("close_friend");
    expect(world.getComponent(worldEid, TownStats)!.friendshipsFormed).toBeGreaterThanOrEqual(1);
    outcome = updateResidentRelationship(
      world,
      a.eid,
      b.info.id,
      { familiarity: 2, trust: -40, affection: -40, conflict: 40 },
      2,
    )!;
    expect(outcome.becameRival).toBe(true);
    expect(outcome.newKind).toBe("rival");
    const edge = world.getComponent(a.eid, ResidentRelationships)!.edges.find((e) => e.id === b.info.id)!;
    expect(edge.conflict).toBeGreaterThanOrEqual(38);
    expect(edge.affection).toBeGreaterThanOrEqual(0);
    expect(edge.trust).toBeGreaterThanOrEqual(0);

    const idle: ResidentRelationshipsComponent = {
      lastDecayDay: 1,
      edges: [
        { id: "r02", familiarity: 30, trust: 30, affection: 30, conflict: 0, lastContactDay: 1 },
        { id: "r03", familiarity: 5, trust: 5, affection: 5, conflict: 0, lastContactDay: 1 },
      ],
    };
    const day2 = decayRelationshipsComponent(idle, 2);
    expect(day2.relationships.edges[0]!.familiarity).toBe(30);
    const day3 = decayRelationshipsComponent(day2.relationships, 3);
    expect(day3.relationships.edges[0]!.familiarity).toBeLessThan(30);
    const after14 = decayRelationshipsComponent(day3.relationships, 15);
    expect(after14.pruned).toBeGreaterThanOrEqual(1);
    expect(after14.relationships.edges.some((e) => e.id === "r03")).toBe(false);

    const many: ResidentRelationshipsComponent = {
      lastDecayDay: 1,
      edges: Array.from({ length: 5 }, (_, i) => ({
        id: `r${i + 20}`,
        familiarity: 10 + i * 10,
        trust: 10 + i * 10,
        affection: 10 + i * 10,
        conflict: 0,
        lastContactDay: 1,
      })),
    };
    const trimmed = applyRelationshipDelta(
      many,
      "r99",
      { familiarity: 80, trust: 80, affection: 80 },
      2,
      4,
    );
    expect(trimmed.relationships.edges).toHaveLength(4);
    expect(trimmed.evicted).toBeGreaterThanOrEqual(1);
    expect(trimmed.relationships.edges.some((e) => e.id === "r99")).toBe(true);
    expect(trimmed.relationships.edges.some((e) => e.id === "r20")).toBe(false);

    const happy = { fear: 10, joy: 65, anger: 10, sadness: 10, disgust: 10 };
    const angry = { fear: 20, joy: 25, anger: 85, sadness: 30, disgust: 45 };
    const baseActor = {
      trait: "socialite",
      sociability: 0.6,
      socialSkill: 60,
      careSkill: 70,
      emotions: happy,
      memoryPersonBias: 0,
    };
    const positive = evaluateSocialEncounter({
      seed: 1,
      tick: 10,
      a: { ...baseActor, id: "r01" },
      b: { ...baseActor, id: "r02", socialSkill: 50 },
    });
    const negative = evaluateSocialEncounter({
      seed: 1,
      tick: 10,
      a: { ...baseActor, id: "r01", emotions: angry },
      b: { ...baseActor, id: "r02", emotions: angry, memoryPersonBias: -0.8 },
      edgeAtoB: { id: "r02", familiarity: 30, trust: 20, affection: 20, conflict: 45, lastContactDay: 1 },
      edgeBtoA: { id: "r01", familiarity: 30, trust: 20, affection: 20, conflict: 45, lastContactDay: 1 },
    });
    expect(positive.conflict).toBe(false);
    expect(positive.quality).toBeGreaterThan(negative.quality);
    expect(negative.conflict).toBe(true);
    expect(negative.memoryKind).toBe("conflict");
    const helped = evaluateSocialEncounter({
      seed: 2,
      tick: 20,
      a: { ...baseActor, id: "r01" },
      b: {
        ...baseActor,
        id: "r02",
        emotions: { fear: 10, joy: 20, anger: 10, sadness: 75, disgust: 10 },
        memoryPersonBias: 0.5,
      },
      edgeAtoB: { id: "r02", familiarity: 60, trust: 65, affection: 75, conflict: 0, lastContactDay: 1 },
      edgeBtoA: { id: "r01", familiarity: 60, trust: 65, affection: 75, conflict: 0, lastContactDay: 1 },
    });
    expect(helped.memoryKind).toBe("help");
    expect(
      evaluateSocialEncounter({
        seed: 1,
        tick: 10,
        a: { ...baseActor, id: "r01" },
        b: { ...baseActor, id: "r02", socialSkill: 50 },
      }),
    ).toEqual(positive);
  });
});

describe("life events, behavior influence and succession", () => {
  it("sad residents seek close friends; rivals/memory bias place weights", () => {
    const { server, world } = makeWorld({ residentCount: 12 });
    const sad = findResident(world, (i) => i.id === "r05");
    const friend = findResident(world, (i) => i.id === "r02");
    // Make r02 a close friend of r05 and park r02 awake at the tavern.
    world.setComponent(sad.eid, ResidentRelationships, {
      ...world.getComponent(sad.eid, ResidentRelationships)!,
      edges: [
        ...world
          .getComponent(sad.eid, ResidentRelationships)!
          .edges.filter((edge) => edge.id !== friend.info.id),
        {
          id: friend.info.id,
          familiarity: 85,
          trust: 75,
          affection: 85,
          conflict: 0,
          lastContactDay: 1,
        },
      ],
    });
    const friendMotion = ensureResidentMotion(world, friend.eid, friend.info, DEFAULT_TOWN_SEED);
    friendMotion.busyUntilTick = 5000;
    friendMotion.busyAction = "leisure";
    world.setComponent(friend.eid, ResidentState, {
      ...world.getComponent(friend.eid, ResidentState)!,
      activity: "leisure",
      goal: "leisure",
      placeId: "tavern",
      indoor: true,
    });
    const sadMotion = ensureResidentMotion(world, sad.eid, sad.info, DEFAULT_TOWN_SEED);
    sadMotion.busyUntilTick = 0;
    sadMotion.lastShopDay = 1;
    world.setComponent(sad.eid, ResidentNeeds, {
      hunger: 95,
      thirst: 95,
      energy: 95,
      social: 70,
      hygiene: 95,
    });
    world.setComponent(sad.eid, Emotions, {
      fear: 10,
      joy: 30,
      anger: 10,
      sadness: 85,
      disgust: 10,
    });
    world.setTick(2049);
    server.step();
    const state = world.getComponent(sad.eid, ResidentState)!;
    expect(state.goal).toBe("leisure");
    expect(state.placeId).toBe("tavern");
    void sadMotion;
  });

  it("records wedding memories/spouse bonds, selects higher-skill successor, and handles grief + edge cleanup", () => {
    const { server, world, worldEid } = makeWorld({ residentCount: 50 });
    const doctor = residentByRole(world, "doctor");
    const survivor = findResident(
      world,
      (i, eid) => eid !== doctor.eid && i.role === "clerk",
    );
    const farmers = (world.query(ResidentInfo) as number[])
      .map((eid) => ({ eid, info: world.getComponent(eid, ResidentInfo)! }))
      .filter((row) => row.info.role === "farmer")
      .slice(0, 2);
    expect(farmers).toHaveLength(2);
    for (const [index, row] of farmers.entries()) {
      const skills = world.getComponent(row.eid, ResidentSkills)!;
      world.setComponent(row.eid, ResidentSkills, {
        levels: { ...skills.levels, care: index === 0 ? 55 : 4 },
        progress: { ...skills.progress },
      });
    }
    world.setComponent(doctor.eid, ResidentFamily, {
      ...world.getComponent(doctor.eid, ResidentFamily)!,
      spouseId: null,
      childrenIds: farmers.map((row) => row.info.id),
    });
    for (const row of farmers) {
      world.setComponent(row.eid, ResidentFamily, {
        ...world.getComponent(row.eid, ResidentFamily)!,
        parentIds: [doctor.info.id],
        spouseId: null,
      });
    }

    handleResidentMarriageHook(
      world,
      doctor.eid,
      doctor.info,
      survivor.eid,
      survivor.info,
      doctor.info.homeId,
      10,
    );
    const spouseRel = world
      .getComponent(doctor.eid, ResidentRelationships)!
      .edges.find((e) => e.id === survivor.info.id)!;
    expect(classifyRelationship(spouseRel)).toBe("close_friend");
    expect(spouseRel.affection).toBeGreaterThanOrEqual(80);
    expect(
      world.getComponent(doctor.eid, ResidentMemory)!.memories.some((m) => m.kind === "wedding"),
    ).toBe(true);
    expect(
      world.getComponent(survivor.eid, ResidentMemory)!.memories.some((m) => m.kind === "wedding"),
    ).toBe(true);

    world.setComponent(doctor.eid, ResidentLifecycle, {
      ...world.getComponent(doctor.eid, ResidentLifecycle)!,
      ageTicks: world.getComponent(doctor.eid, ResidentLifecycle)!.lifespanTicks - 100,
    });
    const sadnessBefore = world.getComponent(survivor.eid, Emotions)!.sadness;
    world.setTick(2 * TOWN_TICKS_PER_DAY + 599);
    server.step();
    expect(world.hasEntity(doctor.eid)).toBe(false);
    expect(world.getComponent(worldEid, TownStats)!.residentDeaths).toBe(1);
    expect(world.getComponent(farmers[0]!.eid, ResidentInfo)!.role).toBe("doctor");
    expect(world.getComponent(farmers[1]!.eid, ResidentInfo)!.role).toBe("farmer");

    const survivorMemory = world.getComponent(survivor.eid, ResidentMemory)!;
    const grief = survivorMemory.memories.find((m) => m.kind === "death");
    expect(grief).toBeDefined();
    expect(grief!.valence).toBeLessThan(-40);
    expect(grief!.residentIds).toContain(doctor.info.id);
    expect(world.getComponent(survivor.eid, Emotions)!.sadness).toBeGreaterThanOrEqual(sadnessBefore);
    expect(
      world.getComponent(survivor.eid, ResidentRelationships)!.edges.some((e) => e.id === doctor.info.id),
    ).toBe(false);

    const livingIds = new Set(
      (world.query(ResidentInfo) as number[]).map(
        (eid) => world.getComponent(eid, ResidentInfo)!.id,
      ),
    );
    for (const eid of world.query(ResidentRelationships) as number[]) {
      for (const edge of world.getComponent(eid, ResidentRelationships)!.edges) {
        expect(livingIds.has(edge.id), `dead edge ${edge.id}`).toBe(true);
      }
    }
  });

  it("spawns newborns with fresh skills/memory and parent relationships, with birth memories for parents", () => {
    const { server, world } = makeWorld({ residentCount: 12 });
    const adults = (world.query(ResidentInfo) as number[])
      .map((eid) => ({
        eid,
        info: world.getComponent(eid, ResidentInfo)!,
        life: world.getComponent(eid, ResidentLifecycle)!,
      }))
      .filter((row) => row.life.lifeStage === "adult");
    const female = adults.find((row) => row.life.sex === "female")!;
    const male = adults.find((row) => row.life.sex === "male" && row.eid !== female.eid)!;
    expect(female).toBeDefined();
    expect(male).toBeDefined();
    world.setComponent(female.eid, ResidentFamily, {
      ...world.getComponent(female.eid, ResidentFamily)!,
      spouseId: male.info.id,
    });
    world.setComponent(male.eid, ResidentFamily, {
      ...world.getComponent(male.eid, ResidentFamily)!,
      spouseId: female.info.id,
    });
    world.setComponent(female.eid, ResidentLifecycle, {
      ...world.getComponent(female.eid, ResidentLifecycle)!,
      pregnancy: makeHumanPregnancy({
        dueTick: world.tick + 1,
        conceivedTick: world.tick,
        fatherId: male.info.id,
        fatherEntityId: male.eid,
        fatherName: male.info.name,
        fatherGenome: world.getComponent(male.eid, ResidentGenome)!,
        litterSize: 1,
      }),
    });
    const beforeIds = new Set(
      (world.query(ResidentInfo) as number[]).map(
        (eid) => world.getComponent(eid, ResidentInfo)!.id,
      ),
    );
    server.step();
    server.step();
    const newbornEid = (world.query(ResidentInfo) as number[]).find(
      (eid) => !beforeIds.has(world.getComponent(eid, ResidentInfo)!.id),
    );
    expect(newbornEid).toBeDefined();
    const newbornSkills = world.getComponent(newbornEid!, ResidentSkills)!;
    expect(Object.keys(newbornSkills.levels)).toHaveLength(0);
    expect(Object.keys(newbornSkills.progress)).toHaveLength(0);
    expect(world.getComponent(newbornEid!, ResidentMemory)!.memories).toHaveLength(0);
    const newbornEdges = world
      .getComponent(newbornEid!, ResidentRelationships)!
      .edges.map((edge) => edge.id);
    expect(newbornEdges).toContain(female.info.id);
    expect(newbornEdges).toContain(male.info.id);
    expect(
      world.getComponent(female.eid, ResidentMemory)!.memories.some((m) => m.kind === "birth"),
    ).toBe(true);
    expect(
      world.getComponent(male.eid, ResidentMemory)!.memories.some((m) => m.kind === "birth"),
    ).toBe(true);
    const newbornId = world.getComponent(newbornEid!, ResidentInfo)!.id;
    expect(
      world
        .getComponent(female.eid, ResidentRelationships)!
        .edges.some((edge) => edge.id === newbornId),
    ).toBe(true);
  });
});

describe("skills, learning rate and work satisfaction", () => {
  it("maps roles, applies diminishing returns, age/genome/trait learning rates, and skill-positive work appraisal", () => {
    expect(SKILL_IDS.length).toBeGreaterThanOrEqual(10);
    expect(ROLE_PRIMARY_SKILL.farmer).toBe("farming");
    expect(ROLE_PRIMARY_SKILL.doctor).toBe("care");
    expect(ROLE_PRIMARY_SKILL.teacher).toBe("teaching");
    expect(ROLE_PRIMARY_SKILL.retiree).toBeNull();

    const base = founderResidentGenome(DEFAULT_TOWN_SEED, 0, { id: "r-skill" });
    const high = {
      ...base,
      loci: {
        ...base.loci,
        diligence: [950, 950] as [number, number],
        curiosity: [950, 950] as [number, number],
      },
    };
    const low = {
      ...base,
      loci: {
        ...base.loci,
        diligence: [50, 50] as [number, number],
        curiosity: [50, 50] as [number, number],
      },
    };
    const prefs = (trait: "diligent" | "homebody") => ({
      favoriteSocialPlace: "plaza",
      favoriteLeisurePlace: "pond",
      favoriteMealVenue: "home",
      favoriteWeather: "clear" as const,
      trait,
      friends: [],
      emotionalSensitivity: 1,
    });
    const child = learningRateMultiplier({ ageGroup: "child" }, prefs("diligent"), high);
    const adult = learningRateMultiplier({ ageGroup: "adult" }, prefs("diligent"), high);
    const elder = learningRateMultiplier({ ageGroup: "elder" }, prefs("diligent"), high);
    expect(child).toBeGreaterThan(adult);
    expect(adult).toBeGreaterThan(elder);
    expect(learningRateMultiplier({ ageGroup: "adult" }, prefs("diligent"), high)).toBeGreaterThan(
      learningRateMultiplier({ ageGroup: "adult" }, prefs("homebody"), high),
    );
    expect(learningRateMultiplier({ ageGroup: "adult" }, prefs("homebody"), high)).toBeGreaterThan(
      learningRateMultiplier({ ageGroup: "adult" }, prefs("homebody"), low),
    );

    expect(skillPracticePerTick(emptyResidentSkills(), "farming", 1, 1)).toBeGreaterThan(
      skillPracticePerTick({ levels: { farming: 80 }, progress: {} }, "farming", 1, 1),
    );
    let skills = emptyResidentSkills();
    const first = applySkillProgress(skills, "farming", 160);
    expect(first.levelUps).toBe(1);
    expect(skillLevel(first.skills, "farming")).toBe(1);
    expect(first.skills.progress.farming).toBe(60);
    skills = applySkillProgress(first.skills, "farming", 45).skills;
    expect(skillLevel(skills, "farming")).toBe(2);
    expect(skills.progress.farming).toBe(5);
    const cap = applySkillProgress({ levels: { farming: 100 }, progress: {} }, "farming", 500);
    expect(cap.changed).toBe(false);
    expect(skillLevel(cap.skills, "farming")).toBe(100);

    const map = generateTownMap(DEFAULT_TOWN_SEED);
    const sim = createTownSim(DEFAULT_TOWN_SEED, map, { residents: 50, wildlife: 0, domestic: 0 });
    const plans = planResidents(sim, 50);
    const farmerPlan = plans.find((plan) => plan.info.role === "farmer")!;
    const doctorPlan = plans.find((plan) => plan.info.role === "doctor")!;
    expect(farmerPlan.skills).toEqual(
      founderResidentSkills(
        DEFAULT_TOWN_SEED,
        plans.indexOf(farmerPlan),
        farmerPlan.info,
        farmerPlan.genome,
        farmerPlan.preferences,
      ),
    );
    expect(skillLevel(farmerPlan.skills, "farming")).toBeGreaterThanOrEqual(22);
    expect(skillLevel(doctorPlan.skills, "care")).toBeGreaterThanOrEqual(22);
    expect(skillLevel(doctorPlan.skills, "farming")).toBe(0);
    expect(Object.keys(newbornResidentSkills().levels)).toHaveLength(0);
    expect(topSkills(farmerPlan.skills, 2)[0]!.id).toBe("farming");

    // Live work/study growth.
    const { server, world } = makeWorld({ residentCount: 12 });
    const farmer = residentByRole(world, "farmer");
    const student = residentByRole(world, "student");
    const teacher = residentByRole(world, "teacher");
    const setWorking = (eid: number, activity: "working" | "studying", placeId: string) => {
      world.setComponent(eid, ResidentState, {
        ...world.getComponent(eid, ResidentState)!,
        activity,
        goal: activity === "working" ? "work" : "school",
        placeId,
        indoor: true,
      });
    };
    const teacherSkills = world.getComponent(teacher.eid, ResidentSkills)!;
    world.setComponent(teacher.eid, ResidentSkills, {
      levels: { ...teacherSkills.levels, teaching: 90 },
      progress: { ...teacherSkills.progress },
    });
    setWorking(farmer.eid, "working", farmer.info.workplaceId!);
    setWorking(student.eid, "studying", "school");
    setWorking(teacher.eid, "working", "school");
    const farmingBefore = skillLevel(world.getComponent(farmer.eid, ResidentSkills), "farming");
    const learningBefore = skillLevel(world.getComponent(student.eid, ResidentSkills), "learning");
    const teacherBefore = skillLevel(world.getComponent(teacher.eid, ResidentSkills), "teaching");
    world.setTick(899);
    for (let i = 0; i < 600; i += 1) server.step();
    const farmingAfter = world.getComponent(farmer.eid, ResidentSkills)!;
    const learningAfter = world.getComponent(student.eid, ResidentSkills)!;
    const teacherAfter = world.getComponent(teacher.eid, ResidentSkills)!;
    expect(
      skillLevel(farmingAfter, "farming") > farmingBefore ||
        (farmingAfter.progress.farming ?? 0) > 0,
    ).toBe(true);
    expect(
      skillLevel(learningAfter, "learning") > learningBefore ||
        (learningAfter.progress.learning ?? 0) > 0,
    ).toBe(true);
    expect(
      skillLevel(teacherAfter, "teaching") > teacherBefore ||
        (teacherAfter.progress.teaching ?? 0) > 0,
    ).toBe(true);
    expect(skillLevel(farmingAfter, "farming")).toBeLessThanOrEqual(100);

    // High skill improves work satisfaction (joy up, anger down).
    const emoWorld = makeWorld({ residentCount: 4 }).world;
    const emoEid = (emoWorld.query(ResidentInfo) as number[])[0]!;
    const emoInfo = emoWorld.getComponent(emoEid, ResidentInfo)!;
    const emoPrefs = emoWorld.getComponent(emoEid, ResidentPreferences)!;
    const runWork = (skill: number) => {
      const motion = ensureResidentMotion(emoWorld, emoEid, emoInfo, DEFAULT_TOWN_SEED);
      motion.emotionAcc = { fear: 0, joy: 0, anger: 0, sadness: 0, disgust: 0 };
      let emotions = { fear: 20, joy: 45, anger: 25, sadness: 15, disgust: 10 };
      for (let i = 0; i < 160; i += 1) {
        emotions = updateResidentEmotions({
          world: emoWorld,
          eid: emoEid,
          seed: DEFAULT_TOWN_SEED,
          info: emoInfo,
          prefs: emoPrefs,
          state: {
            activity: "working",
            goal: "work",
            placeId: emoInfo.workplaceId ?? "farm-field",
            brain: "bt",
            indoor: true,
          },
          needs: { hunger: 80, thirst: 80, energy: 80, social: 80, hygiene: 80 },
          motion,
          emotions,
          weather: "clear",
          phase: "day",
          companions: 0,
          friendPresent: false,
          nearPredator: false,
          atFavoritePlace: false,
          socializingLike: false,
          workSkill: skill,
        });
      }
      return emotions;
    };
    const happyWork = runWork(90);
    const unhappyWork = runWork(5);
    expect(happyWork.joy).toBeGreaterThan(unhappyWork.joy);
    expect(happyWork.anger).toBeLessThan(unhappyWork.anger);
  });
});

describe("integration, determinism, AI, restore and offline", () => {
  it("evolves memories/relationships/skills in a live day deterministically and exposes AI summaries", () => {
    const run = () => {
      const { server, world, worldEid } = makeWorld({ residentCount: 12 });
      for (let i = 0; i < 2100; i += 1) server.step();
      const rows = (world.query(ResidentInfo) as number[])
        .map((eid) => ({
          id: world.getComponent(eid, ResidentInfo)!.id,
          memory: world.getComponent(eid, ResidentMemory),
          relationships: world.getComponent(eid, ResidentRelationships),
          skills: world.getComponent(eid, ResidentSkills),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return {
        rows,
        stats: { ...world.getComponent(worldEid, TownStats)! },
        serialized: JSON.stringify(rows),
      };
    };
    const a = run();
    const b = run();
    expect(a.serialized).toBe(b.serialized);
    expect(a.stats).toEqual(b.stats);
    expect(a.stats.memoriesRecorded).toBeGreaterThan(0);
    expect(a.stats.skillLevelUps).toBeGreaterThan(0);
    expect(a.stats.socialEncounters).toBeGreaterThan(0);
    expect(a.stats.relationshipEdgesFormed + 0).toBeGreaterThan(0);
    expect(
      a.rows.some((row) => (row.memory?.memories.length ?? 0) > 0),
    ).toBe(true);
    expect(
      a.rows.some((row) => Object.keys(row.skills?.levels ?? {}).length > 0),
    ).toBe(true);
    for (const row of a.rows) {
      expect(row.memory!.memories.length).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
      expect(row.relationships!.edges.length).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
      for (const id of SKILL_IDS) expect(skillLevel(row.skills, id)).toBeLessThanOrEqual(100);
    }

    // AI observation summary after adding explicit memories.
    const { server, world } = makeWorld({ residentCount: 8 });
    const target = findResident(world, (i) => i.id === "r01");
    server.step();
    recordResidentMemory(world, target.eid, {
      tick: 10,
      kind: "social",
      importance: 50,
      valence: 30,
      placeId: "tavern",
      residentIds: ["r02"],
    });
    const obs = buildObservation(world, target.eid)!;
    expect(obs).not.toBeNull();
    expect(obs.memories.count).toBeGreaterThanOrEqual(1);
    expect(obs.memories.top.length).toBeGreaterThanOrEqual(1);
    expect(obs.memories.top.length).toBeLessThanOrEqual(5);
    expect(typeof obs.memories.top[0]!.summary).toBe("string");
    expect(Array.isArray(obs.relationships.friends)).toBe(true);
    expect(Array.isArray(obs.relationships.closeFriends)).toBe(true);
    expect(Array.isArray(obs.relationships.rivals)).toBe(true);
    expect(obs.relationships.top.length).toBeLessThanOrEqual(5);
    expect(obs.relationships.edges).toBeGreaterThan(0);
    expect(Array.isArray(obs.skills.top)).toBe(true);
    expect(obs.skills.roleSkill).not.toBeNull();
    expect(typeof obs.skills.social).toBe("number");
    expect(typeof obs.skills.learning).toBe("number");
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("memories");
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("relationships");
    expect(TOWN_AI_SYSTEM_PROMPT).toContain("skills");
  });

  it("restores mid-state memory/relationship/skill components and continues safely", () => {
    const { server, world } = makeWorld({ residentCount: 8 });
    for (let i = 0; i < 900; i += 1) server.step();
    const snapshot = serializeWorld(world, { worldId: "social-restore", gameId: "town" });
    const rows = (w: any) =>
      (w.query(ResidentInfo) as number[])
        .map((eid) => ({
          id: w.getComponent(eid, ResidentInfo)!.id,
          memory: w.getComponent(eid, ResidentMemory),
          relationships: w.getComponent(eid, ResidentRelationships),
          skills: w.getComponent(eid, ResidentSkills),
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    const restored = new WorldServer({
      game: createTownGame({
        seed: DEFAULT_TOWN_SEED,
        residentCount: 8,
        wildlifeCount: 0,
        domesticCount: 0,
      }),
      worldId: "social-restore",
      tickRate: 20,
      viewRadius: TOWN_DEFAULT_VIEW_RADIUS,
      snapshot,
      logger: silentLogger(),
    });
    expect(rows(restored.world)).toEqual(rows(world));
    for (let i = 0; i < 120; i += 1) restored.step();
    for (const row of rows(restored.world) as Array<{
      memory: ResidentMemoryComponent;
      relationships: ResidentRelationshipsComponent;
      skills: { levels: Record<string, number> };
    }>) {
      expect(row.memory.memories.length).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
      expect(row.relationships.edges.length).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
      for (const id of SKILL_IDS) {
        expect(skillLevel(row.skills as any, id)).toBeGreaterThanOrEqual(0);
        expect(skillLevel(row.skills as any, id)).toBeLessThanOrEqual(100);
      }
    }
  });

  it("advances memory/relationship/skill aging offline safely and deterministically without stats/events", () => {
    const setup = () => {
      const { server, world, worldEid } = makeWorld({ residentCount: 8 });
      const target = findResident(world, (i) => i.id === "r01");
      for (let i = 0; i < 300; i += 1) server.step();
      recordResidentMemory(world, target.eid, {
        tick: world.tick,
        kind: "social",
        importance: 40,
        valence: 30,
        placeId: "tavern",
        residentIds: ["r02"],
      });
      recordResidentMemory(world, target.eid, {
        tick: 0,
        kind: "meal",
        importance: 6,
        valence: 5,
        placeId: "bakery",
      });
      const beforeStats = { ...world.getComponent(worldEid, TownStats)! };
      const beforeResidents = (world.query(ResidentInfo) as number[]).length;
      const fromTick = Math.max(world.tick, 1);
      const toTick = fromTick + 60 * TOWN_TICKS_PER_DAY;
      world.setTick(toTick);
      advanceTownOffline(
        world,
        {
          fromTick,
          toTick,
          elapsedTicks: 60 * TOWN_TICKS_PER_DAY,
          elapsedMs: 60 * TOWN_TICKS_PER_DAY * 50,
          appliedMs: 60 * TOWN_TICKS_PER_DAY * 50,
          tickRate: 20,
        },
        DEFAULT_TOWN_SEED,
      );
      return { world, worldEid, beforeStats, beforeResidents, target };
    };
    const a = setup();
    const b = setup();
    expect(a.world.getComponent(a.worldEid, TownStats)).toEqual(a.beforeStats);
    expect((a.world.query(ResidentInfo) as number[]).length).toBe(a.beforeResidents);
    const targetEid = findResident(a.world, (i) => i.id === a.target.info.id).eid;
    const memory = a.world.getComponent(targetEid, ResidentMemory)!;
    expect(memory.memories.length).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
    expect(memory.memories.some((m) => m.kind === "milestone")).toBe(true);
    expect(memory.memories.some((m) => m.kind === "meal" && m.importance <= 6)).toBeFalsy();
    for (const eid of a.world.query(ResidentInfo) as number[]) {
      const rel = a.world.getComponent(eid, ResidentRelationships)!;
      expect(rel.edges.length).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
      for (const edge of rel.edges) {
        for (const key of ["familiarity", "trust", "affection", "conflict"] as const) {
          expect(edge[key]).toBeGreaterThanOrEqual(0);
          expect(edge[key]).toBeLessThanOrEqual(100);
        }
      }
      const skills = a.world.getComponent(eid, ResidentSkills)!;
      for (const id of SKILL_IDS) {
        expect(skillLevel(skills, id)).toBeLessThanOrEqual(100);
      }
    }
    const rows = (w: any) =>
      (w.query(ResidentInfo) as number[])
        .map((eid) => ({
          id: w.getComponent(eid, ResidentInfo)!.id,
          memory: w.getComponent(eid, ResidentMemory),
          relationships: w.getComponent(eid, ResidentRelationships),
          skills: w.getComponent(eid, ResidentSkills),
        }))
        .sort((x, y) => (x.id < y.id ? -1 : 1));
    expect(JSON.stringify(rows(a.world))).toBe(JSON.stringify(rows(b.world)));

    // Extreme offline jump stays bounded (no explosion/unbounded arrays).
    const extremeFrom = a.world.tick;
    const extremeTo = extremeFrom + 3650 * TOWN_TICKS_PER_DAY;
    a.world.setTick(extremeTo);
    advanceTownOffline(
      a.world,
      {
        fromTick: extremeFrom,
        toTick: extremeTo,
        elapsedTicks: 3650 * TOWN_TICKS_PER_DAY,
        elapsedMs: 1e9,
        appliedMs: 1e9,
        tickRate: 20,
      },
      DEFAULT_TOWN_SEED,
    );
    for (const eid of a.world.query(ResidentInfo) as number[]) {
      expect(a.world.getComponent(eid, ResidentMemory)!.memories.length).toBeLessThanOrEqual(
        MEMORY_MAX_ENTRIES,
      );
      expect(
        a.world.getComponent(eid, ResidentRelationships)!.edges.length,
      ).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
    }
  });

  it("records wedding memories/relationship bonds through the natural marriage flow", () => {
    const { server, world, worldEid } = makeWorld({ residentCount: 12 });
    for (let day = 2; day <= 5; day += 1) {
      world.setTick((day - 1) * TOWN_TICKS_PER_DAY + 599);
      server.step();
    }
    const stats = world.getComponent(worldEid, TownStats)!;
    expect(stats.marriages).toBeGreaterThan(0);
    let foundWedding = false;
    let spouseEdgeClose = false;
    for (const eid of world.query(ResidentInfo) as number[]) {
      const family = world.getComponent(eid, ResidentFamily)!;
      if (family.spouseId === null) continue;
      const memory = world.getComponent(eid, ResidentMemory)!;
      if (memory.memories.some((m) => m.kind === "wedding")) foundWedding = true;
      const edge = world
        .getComponent(eid, ResidentRelationships)!
        .edges.find((e) => e.id === family.spouseId);
      if (edge !== undefined && classifyRelationship(edge) === "close_friend") {
        spouseEdgeClose = true;
      }
    }
    expect(foundWedding).toBe(true);
    expect(spouseEdgeClose).toBe(true);
  });

  it("stays bounded and healthy over a 30-day small-town lab run (measured performance/snapshot)", () => {
    const result = runTownSim({
      days: 30,
      residents: 6,
      wildlife: 0,
      domestic: 0,
      sampleEvery: TOWN_TICKS_PER_DAY,
    });
    const summary = result.summary;
    expect(summary.invariants.ok).toBe(true);
    expect(summary.invariants.invalidMemory).toBe(0);
    expect(summary.invariants.memoryOverCapacity).toBe(0);
    expect(summary.invariants.invalidRelationships).toBe(0);
    expect(summary.invariants.relationshipOverCapacity).toBe(0);
    expect(summary.invariants.relationshipsWithDeadEdges).toBe(0);
    expect(summary.invariants.invalidSkills).toBe(0);
    expect(summary.society.memories.total).toBeGreaterThan(0);
    expect(summary.society.memories.avgPerResident).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
    expect(summary.society.memories.maxPerResident).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
    expect(summary.society.relationships.edges).toBeGreaterThan(0);
    expect(summary.society.relationships.maxPerResident).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
    expect(summary.society.relationships.friends + summary.society.relationships.closeFriends).toBeGreaterThan(0);
    expect(summary.society.skills.avgRoleSkill).toBeGreaterThan(0);
    expect(summary.society.skills.maxLevel).toBeGreaterThan(0);
    expect(summary.society.stats.memoriesRecorded).toBeGreaterThan(0);
    expect(summary.society.stats.friendshipsFormed).toBeGreaterThan(0);
    expect(summary.society.stats.skillLevelUps).toBeGreaterThan(0);
    expect(summary.society.relationships.avgAffection).toBeGreaterThan(0);
    expect(summary.society.relationships.avgTrust).toBeGreaterThan(0);
    expect(summary.needs.avg.hunger).toBeGreaterThan(30);
    expect(summary.needs.avg.thirst).toBeGreaterThan(20);
    expect(summary.needs.avg.energy).toBeGreaterThan(20);
    expect(summary.needs.avg.social).toBeGreaterThan(40);
    expect(summary.needs.avg.hygiene).toBeGreaterThan(30);
    expect(summary.emotions.avg.joy).toBeGreaterThan(30);
    expect(summary.emotions.avg.fear).toBeLessThan(60);
    expect(summary.emotions.avg.anger).toBeLessThan(70);
    expect(summary.msPerTick).toBeGreaterThanOrEqual(0);
    expect(summary.msPerTick).toBeLessThan(5);
    expect(summary.snapshotBytes).toBeGreaterThan(0);
    expect(summary.snapshotBytes).toBeLessThan(300_000);
  }, 45000);

  it("keeps pure offline society helpers bounded and deterministic", () => {
    const memory = offlineAgeMemory(
      {
        lastDecayDay: 1,
        memories: [
          { tick: 0, kind: "meal", importance: 6, valence: 5, placeId: "bakery" },
          { tick: 0, kind: "birth", importance: 65, valence: 70, residentIds: ["r02"] },
        ],
      },
      60 * TOWN_TICKS_PER_DAY,
      60,
      60,
    );
    expect(memory.memories.length).toBeLessThanOrEqual(MEMORY_MAX_ENTRIES);
    expect(memory.memories.some((m) => m.kind === "milestone")).toBe(true);
    const rel = offlineAgeRelationships(
      {
        lastDecayDay: 1,
        edges: [
          { id: "r02", familiarity: 5, trust: 5, affection: 5, conflict: 0, lastContactDay: 1 },
          { id: "r03", familiarity: 80, trust: 70, affection: 80, conflict: 0, lastContactDay: 1 },
        ],
      },
      61,
      60,
    );
    expect(rel.relationships.edges.length).toBeLessThanOrEqual(RELATIONSHIP_MAX_EDGES);
    expect(rel.relationships.edges.some((e) => e.id === "r02")).toBe(false);
    expect(rel.relationships.edges.some((e) => e.id === "r03")).toBe(true);
    const base = founderResidentGenome(DEFAULT_TOWN_SEED, 0, { id: "r-skill" });
    const aged = offlineAgeSkills(
      emptyResidentSkills(),
      {
        info: { role: "farmer", ageGroup: "adult", workplaceId: "farm-field" },
        prefs: { trait: "diligent" },
        genome: base,
      },
      60,
    );
    expect(skillLevel(aged, "farming")).toBeGreaterThan(0);
    expect(skillLevel(aged, "farming")).toBeLessThanOrEqual(100);
    expect(
      offlineAgeSkills(
        aged,
        {
          info: { role: "farmer", ageGroup: "adult", workplaceId: "farm-field" },
          prefs: { trait: "diligent" },
          genome: base,
        },
        0,
      ),
    ).toBe(aged);
  });
});
