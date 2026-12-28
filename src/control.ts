import { randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export interface Control {
  actor: string;
  key: string;
  observe(): { day: number; offer?: object | null } | undefined;
  submit(day: number, answer: unknown): boolean;
}

export function authorized(worldId: string, control: Control, request: Record<string, unknown>): boolean {
  if (Object.keys(request).length !== 4 || request.worldId !== worldId ||
      request.actor !== control.actor || typeof request.key !== "string") return false;
  const expected = Buffer.from(control.key);
  const supplied = Buffer.from(request.key);
  return expected.length > 0 && supplied.length === expected.length && timingSafeEqual(expected, supplied);
}

/** One authenticated connection. Only changes to the day or offer warrant a new request. */
export function decisions(control: Control, send: (message: object) => void) {
  let day: number | undefined;
  const seen: (object | null)[] = [];
  let pending: { id: string; offer: object | null } | undefined;

  function poll(): void {
    const view = control.observe();
    const offer = view?.offer ?? null;
    if (pending) {
      if (view && day === view.day && isDeepStrictEqual(pending.offer, offer)) return;
      send({ type: "cancel", id: pending.id });
      pending = undefined;
    }
    if (!view) return;
    if (day !== view.day) {
      day = view.day;
      seen.length = 0;
    }
    if (seen.some(previous => isDeepStrictEqual(previous, offer))) return;
    pending = { id: randomUUID(), offer: structuredClone(offer) };
    seen.push(pending.offer);
    send({ type: "decision", id: pending.id, view });
  }

  function decide(id: string, answer: unknown): void {
    // Recheck synchronously: the window may have changed since the last poll.
    poll();
    let code = "stale";
    if (pending?.id === id && day !== undefined) {
      const accepted = control.submit(day, answer);
      if (accepted) pending = undefined;
      code = accepted ? "accepted" : "rejected";
    }
    send({ type: "decision_result", id, code });
  }

  return { poll, decide };
}
