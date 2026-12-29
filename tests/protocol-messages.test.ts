import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  encodeServerMessage,
  parseClientMessage,
} from "../src/protocol/messages.js";
import type { ServerMessage } from "../src/protocol/messages.js";

function expectInvalid(raw: string, fragment?: string): string {
  const result = parseClientMessage(raw);
  if (result.ok) {
    throw new Error(`Expected ${raw} to be rejected, got ${JSON.stringify(result.value)}`);
  }
  expect(result.error.startsWith("invalid_message")).toBe(true);
  if (fragment !== undefined) expect(result.error).toContain(fragment);
  return result.error;
}

describe("protocol constants", () => {
  it("exports the v2 protocol constant and default message byte limit", () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(64 * 1024);
    expect(DEFAULT_MAX_MESSAGE_BYTES).toBe(65536);
  });
});

describe("parseClientMessage: hello", () => {
  it("parses hello with participantKey", () => {
    const result = parseClientMessage(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "alice" }),
    );
    expect(result).toEqual({
      ok: true,
      value: { type: "hello", protocol: 2, participantKey: "alice" },
    });
  });

  it("parses hello without participantKey and does not add one", () => {
    const result = parseClientMessage(JSON.stringify({ type: "hello", protocol: 2 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({ type: "hello", protocol: 2 });
    expect("participantKey" in result.value).toBe(false);
    expect(result.value.type).toBe("hello");
  });

  it("accepts edge-valid participantKey lengths and other integer protocol values at parse level", () => {
    const key128 = "x".repeat(128);
    const result = parseClientMessage(
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, participantKey: key128 }),
    );
    expect(result.ok).toBe(true);
    if (result.ok && result.value.type === "hello") {
      expect(result.value.participantKey).toBe(key128);
    }

    const unicode = parseClientMessage(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "玩家-é_1" }),
    );
    expect(unicode.ok).toBe(true);

    // Version enforcement is the handshake's job; the parser only requires an integer.
    const future = parseClientMessage(JSON.stringify({ type: "hello", protocol: 3 }));
    expect(future.ok).toBe(true);
    if (future.ok && future.value.type === "hello") {
      expect(future.value.protocol).toBe(3);
    }
  });

  it("rejects hello with a wrong protocol type or missing protocol", () => {
    expectInvalid(JSON.stringify({ type: "hello", protocol: "1" }), "protocol");
    expectInvalid(JSON.stringify({ type: "hello", protocol: null }), "protocol");
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2.5 }), "protocol");
    expectInvalid(JSON.stringify({ type: "hello" }), "protocol");
  });

  it("rejects empty, oversized, non-string, or control-character participantKey", () => {
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "" }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "x".repeat(129) }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: 123 }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "bad\u0000key" }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "line\nbreak" }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "tab\there" }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "ctl\u001f" }),
      "participantKey",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: null }),
      "participantKey",
    );
  });

  it("parses hello with a valid token and preserves participantKey", () => {
    const token512 = "t".repeat(512);
    const result = parseClientMessage(
      JSON.stringify({ type: "hello", protocol: 2, participantKey: "alice", token: token512 }),
    );
    expect(result).toEqual({
      ok: true,
      value: { type: "hello", protocol: 2, participantKey: "alice", token: token512 },
    });

    const unicode = parseClientMessage(
      JSON.stringify({ type: "hello", protocol: 2, token: "sécret-玩家" }),
    );
    expect(unicode.ok).toBe(true);
    if (unicode.ok && unicode.value.type === "hello") {
      expect(unicode.value.token).toBe("sécret-玩家");
    }
  });

  it("rejects invalid hello token values", () => {
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2, token: "" }), "token");
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, token: "t".repeat(513) }),
      "token",
    );
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2, token: 123 }), "token");
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2, token: null }), "token");
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, token: "bad\u0000token" }),
      "token",
    );
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, token: "line\nbreak" }),
      "token",
    );
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2, token: "tab\there" }), "token");
    expectInvalid(JSON.stringify({ type: "hello", protocol: 2, token: "ctl\u001f" }), "token");
  });

  it("still rejects unknown hello fields when token is present", () => {
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, token: "ok", extra: true }),
      "Unrecognized key",
    );
  });

  it("strictly rejects unknown top-level fields instead of stripping them", () => {
    expectInvalid(
      JSON.stringify({ type: "hello", protocol: 2, extra: true }),
      "Unrecognized key",
    );
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", extra: 1 }),
      "Unrecognized key",
    );
    expectInvalid(
      JSON.stringify({ type: "ping", extra: "x" }),
      "Unrecognized key",
    );

    // Without the unknown field the same messages parse.
    expect(parseClientMessage(JSON.stringify({ type: "hello", protocol: 2 })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: "command", name: "move" })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: "ping" })).ok).toBe(true);
  });
});

describe("parseClientMessage: invalid input", () => {
  it("returns invalid_json for malformed JSON", () => {
    for (const raw of ["", "{", "not json", "{\"type\":\"ping\",}", "undefined", "NaN"]) {
      expect(parseClientMessage(raw)).toEqual({ ok: false, error: "invalid_json" });
    }
  });

  it("rejects unknown message types and non-object JSON roots", () => {
    expectInvalid(JSON.stringify({ type: "nope" }));
    expectInvalid(JSON.stringify({}));
    expectInvalid(JSON.stringify({ type: 123 }));
    expectInvalid(JSON.stringify({ type: "HELLO", protocol: 2 }));
    expectInvalid(JSON.stringify(null));
    expectInvalid(JSON.stringify("hello"));
    expectInvalid(JSON.stringify(42));
    expectInvalid(JSON.stringify([{ type: "ping" }]));
  });
});

describe("parseClientMessage: command", () => {
  it("parses command with and without payload", () => {
    const withoutPayload = parseClientMessage(JSON.stringify({ type: "command", name: "move" }));
    expect(withoutPayload.ok).toBe(true);
    if (!withoutPayload.ok) return;
    expect(withoutPayload.value).toEqual({ type: "command", name: "move" });
    expect("payload" in withoutPayload.value).toBe(false);

    const withPayload = parseClientMessage(
      JSON.stringify({ type: "command", name: "move", payload: { dx: 1, dy: 0 } }),
    );
    expect(withPayload).toEqual({
      ok: true,
      value: { type: "command", name: "move", payload: { dx: 1, dy: 0 } },
    });
  });

  it("accepts any JSON value as command payload", () => {
    const payloads: unknown[] = [
      null,
      true,
      false,
      0,
      -12.5,
      "text",
      "",
      [1, "two", null, { nested: true }],
      { nested: { a: [1, 2, 3] }, b: false },
    ];
    for (const payload of payloads) {
      const result = parseClientMessage(
        JSON.stringify({ type: "command", name: "cmd", payload }),
      );
      expect(result.ok).toBe(true);
      if (result.ok && result.value.type === "command") {
        expect(result.value.payload).toEqual(payload);
      }
    }
  });

  it("rejects empty, too long, non-string, or missing command names", () => {
    expectInvalid(JSON.stringify({ type: "command", name: "" }), "name");
    expectInvalid(JSON.stringify({ type: "command", name: "a".repeat(65) }), "name");
    expectInvalid(JSON.stringify({ type: "command", name: 5 }), "name");
    expectInvalid(JSON.stringify({ type: "command" }), "name");
    expectInvalid(JSON.stringify({ type: "command", payload: { dx: 1 } }), "name");
    expectInvalid(JSON.stringify({ name: "move", payload: {} }));

    const maxName = "a".repeat(64);
    const ok = parseClientMessage(JSON.stringify({ type: "command", name: maxName }));
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.value.type === "command") {
      expect(ok.value.name).toBe(maxName);
    }
  });

  it("parses command with a valid requestId", () => {
    const maxId = "r".repeat(64);
    const result = parseClientMessage(
      JSON.stringify({ type: "command", name: "move", payload: { dx: 1 }, requestId: maxId }),
    );
    expect(result).toEqual({
      ok: true,
      value: { type: "command", name: "move", payload: { dx: 1 }, requestId: maxId },
    });

    const unicode = parseClientMessage(
      JSON.stringify({ type: "command", name: "move", requestId: "req-玩家-1" }),
    );
    expect(unicode.ok).toBe(true);
    if (unicode.ok && unicode.value.type === "command") {
      expect(unicode.value.requestId).toBe("req-玩家-1");
    }
  });

  it("rejects invalid command requestId values", () => {
    expectInvalid(JSON.stringify({ type: "command", name: "move", requestId: "" }), "requestId");
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", requestId: "r".repeat(65) }),
      "requestId",
    );
    expectInvalid(JSON.stringify({ type: "command", name: "move", requestId: 42 }), "requestId");
    expectInvalid(JSON.stringify({ type: "command", name: "move", requestId: null }), "requestId");
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", requestId: "bad\u0000id" }),
      "requestId",
    );
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", requestId: "line\nbreak" }),
      "requestId",
    );
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", requestId: "tab\there" }),
      "requestId",
    );
    expectInvalid(
      JSON.stringify({ type: "command", name: "move", requestId: "ctl\u001f" }),
      "requestId",
    );
  });
});

describe("parseClientMessage: ping", () => {
  it("parses ping with and without t", () => {
    expect(parseClientMessage(JSON.stringify({ type: "ping" }))).toEqual({
      ok: true,
      value: { type: "ping" },
    });
    expect(parseClientMessage(JSON.stringify({ type: "ping", t: 123.45 }))).toEqual({
      ok: true,
      value: { type: "ping", t: 123.45 },
    });
    expect(parseClientMessage(JSON.stringify({ type: "ping", t: 0 })).ok).toBe(true);
    expect(parseClientMessage(JSON.stringify({ type: "ping", t: -5 })).ok).toBe(true);
  });

  it("rejects ping with non-finite or non-number t", () => {
    // 1e999 parses as Infinity in JSON.parse, which must be rejected.
    expectInvalid("{\"type\":\"ping\",\"t\":1e999}", "t");
    expectInvalid(JSON.stringify({ type: "ping", t: "123" }), "t");
    expectInvalid(JSON.stringify({ type: "ping", t: null }), "t");
    expect(parseClientMessage("{\"type\":\"ping\",\"t\":NaN}")).toEqual({
      ok: false,
      error: "invalid_json",
    });
  });
});

describe("encodeServerMessage", () => {
  it("round-trips welcome (with entityId or null) and reject", () => {
    const welcome: ServerMessage = {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      sessionId: "sess-1",
      participantKey: "alice",
      entityId: 7,
      tick: 120,
      tickRate: 20,
    };
    expect(JSON.parse(encodeServerMessage(welcome))).toEqual(welcome);

    const guestWelcome: ServerMessage = {
      type: "welcome",
      protocol: 2,
      sessionId: "sess-2",
      participantKey: "guest-abc",
      entityId: null,
      tick: 0,
      tickRate: 20,
    };
    expect(JSON.parse(encodeServerMessage(guestWelcome))).toEqual(guestWelcome);

    const reject: ServerMessage = { type: "reject", reason: "participant_online" };
    expect(JSON.parse(encodeServerMessage(reject))).toEqual(reject);
  });

  it("round-trips full and delta state messages with transforms, events, and removes", () => {
    const full: ServerMessage = {
      type: "state",
      tick: 10,
      full: true,
      upsert: {
        "1": {
          id: 1,
          kind: "player",
          transform: { x: 0, y: 0, space: "default" },
          components: {
            Player: { color: "#4ade80" },
            Score: { value: 0 },
          },
        },
        "6": {
          id: 6,
          kind: "orb",
          transform: { x: 3, y: 0, space: "default" },
          components: { Orb: { value: 1 } },
        },
      },
      remove: [],
    };
    expect(JSON.parse(encodeServerMessage(full))).toEqual(full);

    const delta: ServerMessage = {
      type: "state",
      tick: 11,
      upsert: {
        "1": {
          id: 1,
          kind: "player",
          transform: { x: 0.3, y: 0, space: "default" },
          components: {
            Player: { color: "#4ade80" },
            Score: { value: 1 },
          },
        },
      },
      remove: [6],
      events: [{ name: "collected", payload: { entityId: 1, value: 1 } }],
    };
    expect(JSON.parse(encodeServerMessage(delta))).toEqual(delta);

    const eventOnly: ServerMessage = {
      type: "state",
      tick: 12,
      upsert: {},
      remove: [],
      events: [{ name: "ping-event" }],
    };
    expect(JSON.parse(encodeServerMessage(eventOnly))).toEqual(eventOnly);
  });

  it("round-trips pong and error messages", () => {
    const pongs: ServerMessage[] = [
      { type: "pong", tick: 5 },
      { type: "pong", t: 987.6, tick: 6 },
    ];
    for (const pong of pongs) {
      expect(JSON.parse(encodeServerMessage(pong))).toEqual(pong);
    }

    const errors: ServerMessage[] = [
      { type: "error", code: "invalid_message", message: "invalid_json" },
      { type: "error", code: "unknown_command", message: "Unknown command: dance" },
      { type: "error", code: "message_too_large", message: "Frame exceeds 65536 bytes" },
    ];
    for (const error of errors) {
      expect(JSON.parse(encodeServerMessage(error))).toEqual(error);
    }
  });

  it("round-trips commandResult messages with ok true and false", () => {
    const success: ServerMessage = {
      type: "commandResult",
      requestId: "req-1",
      name: "move",
      ok: true,
      tick: 12,
    };
    expect(JSON.parse(encodeServerMessage(success))).toEqual(success);
    expect("error" in JSON.parse(encodeServerMessage(success))).toBe(false);

    const failures: ServerMessage[] = [
      {
        type: "commandResult",
        requestId: "req-2",
        name: "move",
        ok: false,
        error: "rate_limited",
        tick: 3,
      },
      {
        type: "commandResult",
        requestId: "req-3",
        name: "missing",
        ok: false,
        error: "unknown_command",
        tick: 4,
      },
      {
        type: "commandResult",
        requestId: "req-4",
        name: "boom",
        ok: false,
        error: "handler_error",
        tick: 5,
      },
      {
        type: "commandResult",
        requestId: "req-5",
        name: "move",
        ok: false,
        error: "forbidden",
        tick: 6,
      },
    ];
    for (const failure of failures) {
      expect(JSON.parse(encodeServerMessage(failure))).toEqual(failure);
    }
  });
});
