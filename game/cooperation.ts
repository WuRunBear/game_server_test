import { bounded, fields } from "./survival.js";

interface Offer {
  playerId: string;
  target: number;
  witnessed: boolean;
}
interface Memory {
  playerId: string;
  day: number;
  target: number;
  result: "kept" | "unconfirmed";
}
export interface CooperationSave {
  offer: Offer | null;
  memories: Memory[];
}

/** One shift per day. The resident remembers the last agreed task with each partner. */
export function createCooperation(playerIds: readonly string[], day: number, validCell: (i: number) => boolean,
                                  saved?: CooperationSave) {
  const memories = new Map<string, Memory>();
  let offer: Offer | null = null;
  if (saved !== undefined) {
    const known = new Set(playerIds);
    if (!fields(saved, "offer", "memories") || !Array.isArray(saved.memories) || saved.memories.length > known.size) {
      throw new Error("Invalid cooperation save");
    }
    if (saved.offer !== null) {
      const row = saved.offer;
      if (!fields(row, "playerId", "target", "witnessed") || !known.has(row.playerId) ||
          !validCell(row.target) || typeof row.witnessed !== "boolean") throw new Error("Invalid offer");
      offer = { ...row };
    }
    for (const row of saved.memories) {
      if (!fields(row, "playerId", "day", "target", "result") || !known.has(row.playerId) ||
          memories.has(row.playerId) || !bounded(row.day, 0, day - 1) || !validCell(row.target) ||
          (row.result !== "kept" && row.result !== "unconfirmed")) throw new Error("Invalid cooperation memory");
      memories.set(row.playerId, { ...row });
    }
  }

  // Choosing the same plot or resting declines the split. Never infer who acted from missing grass.
  function status(plan: number | "rest" | null) {
    if (plan === null) return "pending";
    if (plan === "rest" || plan === offer?.target) return "declined";
    return offer?.witnessed ? "kept" : "accepted";
  }

  return {
    get target() { return offer?.target; },
    propose(playerId: string, target: number) {
      if (offer) return "busy";
      offer = { playerId, target, witnessed: false };
      return "ok";
    },
    witnessed(playerId: string, target: string) {
      if (offer?.playerId === playerId && target === "h" + offer.target) offer.witnessed = true;
    },
    observation() {
      if (offer) return { target: "h" + offer.target, previous: memories.get(offer.playerId)?.result ?? null };
    },
    // After an unconfirmed shift, check the promised plot first for one day only.
    needsCheck(today: number) {
      const prior = offer && memories.get(offer.playerId);
      return prior?.day === today - 1 && prior.result === "unconfirmed";
    },
    personal(playerId: string, today: number, plan: number | "rest" | null) {
      const prior = memories.get(playerId);
      return {
        cooperation: offer?.playerId === playerId ? {
          day: today, target: "h" + offer.target, status: status(plan),
          rangerTarget: typeof plan === "number" ? "h" + plan : null,
        } : null,
        lastCooperation: prior ? { day: prior.day, target: "h" + prior.target, result: prior.result } : null,
      };
    },
    closeDay(day: number, plan: number | "rest") {
      if (!offer) return;
      if (status(plan) !== "declined") {
        const { playerId, target, witnessed } = offer;
        memories.set(playerId, { playerId, target, day, result: witnessed ? "kept" : "unconfirmed" });
      }
      offer = null;
    },
    save: (): CooperationSave => ({ offer: offer && { ...offer }, memories: Array.from(memories.values(), m => ({ ...m })) }),
  };
}
