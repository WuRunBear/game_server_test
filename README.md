# Persistent World Server

A headless, authoritative, persistent virtual-world server kernel that multiple participants can join simultaneously. Game logic is written in **code-first TypeScript**; there is no rendering layer, no JSON content DSL, and no visual editor.

Product goal: **an independent, continuously running, saveable/restorable virtual world that multiple participants join at the same time.**

## What is in the box

- **Code-first world model** — entities with monotonic ids, typed components (`defineComponent`), optional 2D transforms, unique owner keys, spatial hash queries. No ECS library required.
- **Authoritative fixed-tick simulation** — drift-compensated ticker, queued client commands with per-tick budgets, ordered game systems, isolated error handling.
- **Multi-participant sessions** — `hello`/`welcome` handshake, guest keys, duplicate-key rejection, entity ownership binding (`ownerKey`), reconnect/resume after restart, `onJoin`/`onLeave` hooks.
- **Interest management & delta sync** — per-client AOI filtering (same `space`, `viewRadius`), global entities, own entity always visible, `"owner"`-only components, per-entity versioning, first-state `full` + subsequent `upsert`/`remove`/`events`.
- **Versioned wire protocol v1** — JSON over WebSocket text frames; transport-neutral `WorldServer` core; full spec in [`docs/protocol.md`](docs/protocol.md).
- **Persistence** — detached JSON snapshots with strict validation (`zod`), world/game id checks, fail-fast on corrupt or mismatched saves, atomic queued file writes (`FileWorldStore`) and in-memory store for tests, auto-save + graceful save on stop (`WorldHost`), `persist: false` transient components, optional `saveState`/`restoreState` game hooks.
- **Reference demo game** (`games/demo`) — four players share a bounded arena, move via the `move` command and collect orbs; used to validate the kernel end to end.

Design baseline: [`docs/design.md`](docs/design.md). Agent/contribution rules: [`AGENTS.md`](AGENTS.md).

## Quick start

```bash
pnpm install
pnpm test          # 130+ unit/integration/e2e tests (vitest)
pnpm typecheck
pnpm build

pnpm start         # run the demo world on ws://0.0.0.0:3000
pnpm tsx scripts/smoke-client.ts ws://127.0.0.1:3000 alice
```

Environment for `pnpm start`:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | WebSocket listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `WORLD_ID` | `demo` | World id (also snapshot filename) |
| `WORLD_DATA_DIR` | `data/worlds` | Snapshot directory |
| `TICK_RATE` | `20` | Simulation ticks per second |
| `VIEW_RADIUS` | `32` | Interest radius in world units (may be `Infinity` via code) |
| `SAVE_INTERVAL_TICKS` | `1200` | Auto-save cadence in ticks (`0` disables) |
| `MAX_COMMANDS_PER_TICK` | `8` | Per-participant command budget between ticks |

Stop with `SIGINT`/`SIGTERM`: the server closes connections and flushes a final snapshot before exiting. Restarting with the same `WORLD_ID`/`WORLD_DATA_DIR` restores entities, tick and game state; participants reusing their `participantKey` automatically resume their owned entities.

## Writing a game

A game is a TS module exporting `defineGame({ ... })`; see `games/demo/index.ts`. Sketch:

```ts
import { defineComponent } from "../src/core/component.js";
import { defineGame } from "../src/game/definition.js";

const Health = defineComponent<{ current: number; max: number }>("Health", { replicated: true });
const Input = defineComponent<{ dx: number; dy: number }>("Input", { replicated: false, persist: false });

export const myGame = defineGame({
  id: "my-game",
  components: [Health, Input],
  systems: [
    (ctx) => {
      for (const eid of ctx.world.query(Input)) {
        const input = ctx.world.getComponent(eid, Input)!;
        const t = ctx.world.getTransform(eid);
        if (!t) continue;
        ctx.world.updateTransform(eid, { x: t.x + input.dx, y: t.y + input.dy });
      }
    },
  ],
  commands: {
    move: (ctx, session, payload) => {
      // validate payload yourself; never trust raw client data
      if (session.entityId === null) return;
      const p = payload as { dx?: unknown; dy?: unknown };
      if (typeof p?.dx !== "number" || typeof p?.dy !== "number") return;
      ctx.world.setComponent(session.entityId, Input, { dx: p.dx, dy: p.dy });
    },
  },
  onCreate(world) {
    // seed initial entities
  },
  onJoin(ctx, session) {
    if (session.entityId !== null) return; // resumed persisted entity
    const eid = ctx.world.createEntity("avatar", { transform: { x: 0, y: 0, space: "default" } });
    ctx.world.setComponent(eid, Health, { current: 100, max: 100 });
    ctx.bindEntity(session.sessionId, eid);
  },
});
```

Then pass `myGame` to `WorldHost.create({ server: { game: myGame, worldId }, store: new FileWorldStore("data/worlds") })` and attach `WsGateway`.

Kernel boundaries: `src/` stays game-agnostic; all game-specific code lives under `games/<name>/`.

## Layout

```
src/core/         World, typed components, spatial hash, logger
src/game/         GameDefinition / GameContext / SessionInfo contracts
src/protocol/     Protocol v1 messages + zod inbound validation
src/persistence/  Snapshot serialize/validate/restore, memory + atomic file stores
src/server/       WorldServer, WorldHost, FixedTicker, WsGateway, ClientConnection
games/demo/       Reference demo game
tests/            Unit, in-memory server, host/persistence, real WebSocket e2e
docs/             design.md, protocol.md
scripts/          smoke-client.ts
```

## Deliberate non-goals (v1 kernel)

- No rendering, UI, audio or client prediction/reconciliation.
- No binary wire protocol, UDP/WebRTC transport, or lag compensation.
- No account system/TLS termination inside the core (use `participantKey` hooks and deploy behind a proxy/authenticator later).
- No multi-process sharding; one `WorldHost` = one world instance.
- No offline progression simulation; a restored world resumes from its saved tick.
