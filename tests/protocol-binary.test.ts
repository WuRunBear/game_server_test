import { describe, expect, it } from "vitest";
import {
  BINARY_FORMAT_VERSION,
  BINARY_MAGIC_0,
  BINARY_MAGIC_1,
  decodeBinaryClientMessage,
  decodeBinaryServerMessage,
  encodeBinaryClientMessage,
  encodeBinaryServerMessage,
} from "../src/protocol/binary.js";
import {
  PROTOCOL_VERSION,
  encodeServerMessage,
  parseClientMessageBinary,
  type ClientMessage,
  type ServerMessage,
} from "../src/protocol/messages.js";
import {
  encodeBinaryClientMessage as sdkEncodeClient,
  decodeBinaryServerMessage as sdkDecodeServer,
  encodeBinaryServerMessage as sdkEncodeServer,
  decodeBinaryClientMessage as sdkDecodeClient,
} from "../sdk/ts/binary.js";
import { parseServerMessage } from "../sdk/ts/protocol.js";

function roundtripClient(message: ClientMessage): ClientMessage {
  const bytes = encodeBinaryClientMessage(message);
  const decoded = decodeBinaryClientMessage(bytes);
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) throw new Error(decoded.error);
  // JSON-normalize to mirror semantic wire equivalence.
  return JSON.parse(JSON.stringify(decoded.value)) as ClientMessage;
}

function roundtripServer(message: ServerMessage): ServerMessage {
  const bytes = encodeBinaryServerMessage(message);
  const decoded = decodeBinaryServerMessage(bytes);
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) throw new Error(decoded.error);
  return JSON.parse(JSON.stringify(decoded.value)) as ServerMessage;
}

describe("binary frame codec: client messages", () => {
  it("round-trips hello variants including unicode and encoding negotiation", () => {
    const cases: ClientMessage[] = [
      { type: "hello", protocol: PROTOCOL_VERSION },
      { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "alice" },
      {
        type: "hello",
        protocol: PROTOCOL_VERSION,
        participantKey: "玩家-é_🚀",
        token: "sécret-玩家-token",
        transferTicket: "one-time-ticket-é",
      },
      { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "bob", encoding: "json" },
      { type: "hello", protocol: PROTOCOL_VERSION, participantKey: "carol", encoding: "binary" },
    ];
    for (const message of cases) {
      expect(roundtripClient(message)).toEqual(JSON.parse(JSON.stringify(message)));
    }
  });

  it("round-trips command payloads covering every JSON value shape", () => {
    const payloads: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      -1,
      1,
      -9007199254740991,
      9007199254740991,
      1.5,
      -0.0000001,
      1e21,
      "",
      "hello world",
      "你好世界 🌍",
      "repeated",
      [1, "two", null, false, { nested: true }],
      { nested: { a: [1, 2, 3, 4, 5], b: false, c: null } },
      { dx: 1, dy: 0 },
    ];
    for (const payload of payloads) {
      const message: ClientMessage = {
        type: "command",
        name: "act",
        ...(payload !== undefined ? { payload } : {}),
        requestId: "req-玩家-1",
      };
      expect(roundtripClient(message)).toEqual(JSON.parse(JSON.stringify(message)));
    }
  });

  it("round-trips ping with and without t", () => {
    const cases: ClientMessage[] = [
      { type: "ping" },
      { type: "ping", t: 0 },
      { type: "ping", t: 1767000000123 },
      { type: "ping", t: -3.5 },
    ];
    for (const message of cases) {
      expect(roundtripClient(message)).toEqual(JSON.parse(JSON.stringify(message)));
    }
  });

  it("encodes deterministically and interns repeated strings", () => {
    const state: ServerMessage = {
      type: "state",
      tick: 42,
      full: true,
      upsert: {
        "1": {
          id: 1,
          kind: "resource",
          transform: { x: 1.25, y: -3, space: "default" },
          components: {
            Resource: { kind: "wood", amount: 3, tags: ["tree", "tree", "forest"] },
            Meta: { label: "same", label2: "same" },
          },
        },
        "2": {
          id: 2,
          kind: "resource",
          transform: { x: 2.5, y: -3, space: "default" },
          components: {
            Resource: { kind: "wood", amount: 4, tags: ["tree", "tree", "forest"] },
          },
        },
      },
      remove: [],
    };
    const first = encodeBinaryServerMessage(state);
    const second = encodeBinaryServerMessage(state);
    expect(Array.from(first)).toEqual(Array.from(second));
    const decoded = decodeBinaryServerMessage(first);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.value).toEqual(state);
    // Compact vs JSON for repeated entity/component/transform strings.
    expect(first.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(state), "utf8"));
  });
});

describe("binary frame codec: server messages", () => {
  it("round-trips welcome (entity id and null), reject, pong, error, commandResult", () => {
    const messages: ServerMessage[] = [
      {
        type: "welcome",
        protocol: PROTOCOL_VERSION,
        sessionId: "s1",
        participantKey: "alice",
        entityId: 6,
        tick: 12,
        tickRate: 20,
      },
      {
        type: "welcome",
        protocol: PROTOCOL_VERSION,
        sessionId: "s2",
        participantKey: "guest-玩家",
        entityId: null,
        tick: 0,
        tickRate: 20.5,
      },
      { type: "reject", reason: "participant_online" },
      { type: "pong", tick: 7 },
      { type: "pong", tick: 8, t: 1767000000123.25 },
      { type: "error", code: "invalid_message", message: "invalid_json" },
      { type: "error", code: "unknown_command", message: 'Unknown command "dance"' },
      { type: "commandResult", requestId: "r1", name: "move", ok: true, tick: 3 },
      {
        type: "commandResult",
        requestId: "r2",
        name: "craft",
        ok: false,
        error: "rate_limited",
        tick: 4,
      },
      {
        type: "commandResult",
        requestId: "r3",
        name: "missing",
        ok: false,
        error: "unknown_command",
        tick: 5,
      },
    ];
    for (const message of messages) {
      expect(roundtripServer(message)).toEqual(JSON.parse(JSON.stringify(message)));
    }
  });

  it("round-trips full, delta, event-only and transfer states with rich payloads", () => {
    const bigText = "x".repeat(20_000);
    const messages: ServerMessage[] = [
      {
        type: "state",
        tick: 10,
        full: true,
        upsert: {
          "1": {
            id: 1,
            kind: "player",
            transform: { x: 0, y: 0, space: "default" },
            components: {
              Player: { color: "#4ade80", name: "玩家 🚀" },
              Score: { value: 0 },
              Inventory: { items: [{ id: "wood", qty: 2, meta: { ok: true, note: null } }] },
            },
          },
          "6": {
            id: 6,
            kind: "orb",
            components: { Orb: { value: 1 }, Big: { text: bigText } },
          },
        },
        remove: [],
      },
      {
        type: "state",
        tick: 11,
        upsert: {
          "1": {
            id: 1,
            kind: "player",
            transform: { x: 0.3, y: 0, space: "default" },
            components: { Player: { color: "#4ade80" }, Score: { value: 1 } },
          },
        },
        remove: [6],
        events: [
          { name: "collected", payload: { entityId: 1, value: 1, text: "🎉" } },
          { name: "ping-event" },
        ],
      },
      {
        type: "state",
        tick: 12,
        upsert: {},
        remove: [],
        events: [
          {
            name: "transfer",
            payload: {
              targetWorldId: "beta",
              ticket: "one-time-token",
              expiresAtTick: 1200,
              endpoint: "wss://example.com/worlds/beta",
            },
          },
        ],
      },
      {
        type: "state",
        tick: 13,
        full: true,
        upsert: {},
        remove: [],
        events: [],
      },
    ];
    for (const message of messages) {
      const decoded = roundtripServer(message);
      expect(decoded).toEqual(JSON.parse(JSON.stringify(message)));
    }
  });

  it("round-trips large component payloads and unicode without corruption", () => {
    const components: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) {
      components[`C${i}`] = {
        index: i,
        ratio: i / 7,
        label: `label-${i % 10}-重复-é`,
        flags: [i % 2 === 0, i % 3 === 0, null, "same"],
      };
    }
    const message: ServerMessage = {
      type: "state",
      tick: 99,
      full: true,
      upsert: {
        "1": {
          id: 1,
          kind: "complex",
          transform: { x: 123.456, y: -789.012, space: "space-é" },
          components,
        },
      },
      remove: [],
    };
    const decoded = roundtripServer(message);
    expect(decoded).toEqual(JSON.parse(JSON.stringify(message)));
  });
});

describe("binary frame codec: strict decoding and safety", () => {
  it("rejects bad headers, wrong version, direction mismatch, and trailing bytes", () => {
    const valid = encodeBinaryServerMessage({
      type: "state",
      tick: 1,
      upsert: {},
      remove: [],
    });
    const expectInvalid = (bytes: Uint8Array, fragment?: string) => {
      const result = decodeBinaryServerMessage(bytes);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.startsWith("invalid_binary:")).toBe(true);
        if (fragment !== undefined) expect(result.error).toContain(fragment);
      }
    };
    expectInvalid(new Uint8Array([]), "too short");
    expectInvalid(new Uint8Array([0, 0, 0, 0]), "magic");
    const badVersion = valid.slice();
    badVersion[2] = BINARY_FORMAT_VERSION + 1;
    expectInvalid(badVersion, "version");
    const badType = valid.slice();
    badType[3] = 0x7f;
    expectInvalid(badType, "unknown");
    // A client message decoded as a server message is rejected by type id.
    const clientFrame = encodeBinaryClientMessage({ type: "ping", t: 1 });
    expectInvalid(clientFrame, "unknown");
    // Client decoder rejects server frames.
    const serverDecodedAsClient = decodeBinaryClientMessage(valid);
    expect(serverDecodedAsClient.ok).toBe(false);
    // Trailing garbage is rejected.
    const trailing = new Uint8Array(valid.length + 1);
    trailing.set(valid, 0);
    trailing[valid.length] = 0x00;
    expectInvalid(trailing, "trailing");
    // Truncating any prefix before the full frame must fail cleanly.
    for (let length = 0; length < valid.length; length += 1) {
      const result = decodeBinaryServerMessage(valid.slice(0, length));
      expect(result.ok, `prefix ${length}`).toBe(false);
    }
    // Magic bytes are fixed.
    expect(valid[0]).toBe(BINARY_MAGIC_0);
    expect(valid[1]).toBe(BINARY_MAGIC_1);
  });

  it("rejects invalid value tags, string refs, invalid UTF-8, bad flags and non-finite floats", () => {
    // Craft a server error message manually: magic/version/type, code string,
    // then an invalid tag as the message string.
    const header = new Uint8Array([0x50, 0x57, 0x01, 0x86]);
    const withBytes = (body: number[]) => new Uint8Array([...header, ...body]);

    // code literal "x", then bad tag for message.
    const badTag = withBytes([0x05, 1, 0x78, 0x7f]);
    expect(decodeBinaryServerMessage(badTag).ok).toBe(false);

    // string ref 0 with no table entries.
    const badRef = withBytes([0x06, 0, 0x05, 0, 0]);
    const refResult = decodeBinaryServerMessage(badRef);
    expect(refResult.ok).toBe(false);
    if (!refResult.ok) expect(refResult.error).toContain("string table");

    // invalid UTF-8 literal (0xff is not valid UTF-8).
    const badUtf8 = withBytes([0x05, 1, 0xff, 0x05, 0]);
    const utf8Result = decodeBinaryServerMessage(badUtf8);
    expect(utf8Result.ok).toBe(false);
    if (!utf8Result.ok) expect(utf8Result.error).toContain("UTF-8");

    // Ping with unknown flag bit (client frame).
    const badPing = new Uint8Array([0x50, 0x57, 0x01, 0x03, 0x80]);
    expect(decodeBinaryClientMessage(badPing).ok).toBe(false);

    // Pong with float NaN (t tag 0x04 + 8 bytes NaN little-endian).
    const nan = new Uint8Array(8);
    new DataView(nan.buffer).setFloat64(0, Number.NaN, true);
    const badPong = new Uint8Array([0x50, 0x57, 0x01, 0x85, 0x01, 0x01, 0x04, ...nan]);
    const pongResult = decodeBinaryServerMessage(badPong);
    expect(pongResult.ok).toBe(false);
    if (!pongResult.ok) expect(pongResult.error).toContain("non-finite");

    // Non-canonical overlong varint in state tick: 0x80 0x00 encodes 0.
    const badVarint = new Uint8Array([0x50, 0x57, 0x01, 0x83, 0x80, 0x00, 0x00, 0x00, 0x00]);
    const varintResult = decodeBinaryServerMessage(badVarint);
    expect(varintResult.ok).toBe(false);
    if (!varintResult.ok) expect(varintResult.error).toContain("varint");

    // Invalid hello encoding byte (2).
    const badHello = new Uint8Array([
      0x50, 0x57, 0x01, 0x01, 0x08, 0x03 /* protocol 2 → zigzag 4? use proper */,
    ]);
    // flags: encoding present; protocol number: TAG_INT + zigzag(2)=4; encoding=2.
    const validProtocol = [0x03, 0x04];
    const helloBadEncoding = new Uint8Array([
      0x50, 0x57, 0x01, 0x01, 0x08, ...validProtocol, 0x02,
    ]);
    expect(decodeBinaryClientMessage(badHello).ok).toBe(false);
    const helloResult = decodeBinaryClientMessage(helloBadEncoding);
    expect(helloResult.ok).toBe(false);
    if (!helloResult.ok) expect(helloResult.error).toContain("encoding");
  });

  it("enforces value nesting depth bounds on encode and decode", () => {
    let deep: unknown = 0;
    for (let i = 0; i < 70; i += 1) deep = [deep];
    expect(() =>
      encodeBinaryClientMessage({ type: "command", name: "deep", payload: deep }),
    ).toThrow(/nesting too deep/);

    // Craft a nested array chain deeper than the decoder limit.
    const bytes: number[] = [0x50, 0x57, 0x01, 0x82];
    // reject message: reason literal with crafted? Instead use command payload:
    const commandHeader = [0x50, 0x57, 0x01, 0x02];
    const flags = [0x01]; // payload present
    const name = [0x05, 1, 0x78];
    const nested = [...Array.from({ length: 70 }, () => 0x07), 0x01 /* length 1 each missed */];
    void nested;
    // Build arrays each with count 1, ending in null: [ [ ... null ... ] ]
    const chain = [0x00];
    for (let i = 0; i < 70; i += 1) chain.unshift(0x07, 0x01);
    const tooDeep = new Uint8Array([...commandHeader, ...flags, ...name, ...chain]);
    const result = decodeBinaryClientMessage(tooDeep);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("nesting too deep");
    expect(bytes.length).toBeGreaterThan(0);
  });

  it("applies the same zod validation to decoded binary client messages", () => {
    // Empty participantKey is structurally encodable but fails schema validation.
    const bytes = encodeBinaryClientMessage({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      participantKey: "",
    });
    const parsed = parseClientMessageBinary(bytes);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.startsWith("invalid_message:")).toBe(true);
      expect(parsed.error).toContain("participantKey");
    }

    const valid = encodeBinaryClientMessage({
      type: "command",
      name: "move",
      payload: { dx: 1, dy: 0 },
      requestId: "r1",
    });
    expect(parseClientMessageBinary(valid)).toEqual({
      ok: true,
      value: { type: "command", name: "move", payload: { dx: 1, dy: 0 }, requestId: "r1" },
    });
  });

  it("never throws on random corrupt frames", () => {
    let seed = 0x12345678;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 300; i += 1) {
      const length = next() % 64;
      const bytes = new Uint8Array(length);
      for (let j = 0; j < length; j += 1) bytes[j] = next() & 0xff;
      expect(() => decodeBinaryClientMessage(bytes)).not.toThrow();
      expect(() => decodeBinaryServerMessage(bytes)).not.toThrow();
    }
  });
});

describe("binary codec mirrors in src and generated TS SDK", () => {
  it("produces identical bytes and declarations with the generated SDK", () => {
    const messages: ClientMessage[] = [
      { type: "hello", protocol: 2, participantKey: "alice", encoding: "binary" },
      { type: "command", name: "move", payload: { dx: 1, dy: 0 }, requestId: "r1" },
      { type: "ping", t: 123.5 },
    ];
    for (const message of messages) {
      const src = encodeBinaryClientMessage(message);
      const sdk = sdkEncodeClient(message);
      expect(Array.from(sdk)).toEqual(Array.from(src));
      const decoded = sdkDecodeClient(src);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(decoded.value).toEqual(message);
    }
    const serverMessages: ServerMessage[] = [
      {
        type: "state",
        tick: 5,
        upsert: {
          "1": { id: 1, kind: "x", components: { A: { b: [1, "two", null] } } },
        },
        remove: [2],
        events: [{ name: "evt", payload: { ok: true } }],
      },
      { type: "pong", tick: 5, t: 1 },
    ];
    for (const message of serverMessages) {
      const src = encodeBinaryServerMessage(message);
      const sdk = sdkEncodeServer(message);
      expect(Array.from(sdk)).toEqual(Array.from(src));
      const decoded = sdkDecodeServer(src);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(decoded.value).toEqual(message);
      // Generated SDK JSON parser stays unaffected on JSON frames.
      expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
    }
  });

  it("binary encoding is smaller than JSON for a representative state frame", () => {
    const state: ServerMessage = {
      type: "state",
      tick: 100,
      full: true,
      upsert: Object.fromEntries(
        Array.from({ length: 50 }, (_, index) => [
          String(index + 1),
          {
            id: index + 1,
            kind: "resource",
            transform: { x: index * 1.5, y: -index * 0.25, space: "default" },
            components: {
              Resource: { kind: "tree", amount: 5, tags: ["wood", "tree"] },
              Health: { current: 100, max: 100 },
            },
          },
        ]),
      ),
      remove: [],
    };
    const jsonBytes = Buffer.byteLength(encodeServerMessage(state), "utf8");
    const binaryBytes = encodeBinaryServerMessage(state).byteLength;
    expect(binaryBytes).toBeLessThan(jsonBytes);
    // Repeated names/keys/values are substantially deduplicated.
    expect(binaryBytes / jsonBytes).toBeLessThan(0.75);
  });
});
