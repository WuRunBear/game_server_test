import { describe, expect, it } from "vitest";
import {
  action,
  condition,
  cooldown,
  inverter,
  resetBehaviorTree,
  selector,
  sequence,
  succeeder,
  tickBehaviorTree,
  type BtContext,
  type BtNode,
} from "../../games/town/index.js";

interface TestCtx extends BtContext {
  log: string[];
  flags?: Record<string, boolean>;
}

function leaf(name: string, status: "success" | "failure" | "running"): BtNode<TestCtx> {
  return action(name, (ctx) => {
    ctx.log.push(name);
    return status;
  });
}

describe("behavior tree engine", () => {
  it("action and condition return the expected statuses", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    expect(tickBehaviorTree(action("ok", () => "success"), ctx)).toBe("success");
    expect(tickBehaviorTree(action("fail", () => "failure"), ctx)).toBe("failure");
    expect(tickBehaviorTree(action("run", () => "running"), ctx)).toBe("running");
    expect(tickBehaviorTree(condition("yes", () => true), ctx)).toBe("success");
    expect(tickBehaviorTree(condition("no", () => false), ctx)).toBe("failure");
  });

  it("selector returns first non-failure and short-circuits", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    const tree = selector([
      leaf("a-fail", "failure"),
      leaf("b-running", "running"),
      leaf("c-success", "success"),
    ]);
    expect(tickBehaviorTree(tree, ctx)).toBe("running");
    expect(ctx.log).toEqual(["a-fail", "b-running"]);

    const ctx2: TestCtx = { tick: 0, log: [] };
    const allFail = selector([leaf("x", "failure"), leaf("y", "failure")]);
    expect(tickBehaviorTree(allFail, ctx2)).toBe("failure");
    expect(ctx2.log).toEqual(["x", "y"]);

    expect(tickBehaviorTree(selector([]), ctx2)).toBe("failure");
  });

  it("selector picks the first success when no branch runs", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    const tree = selector([
      leaf("a-fail", "failure"),
      leaf("b-success", "success"),
      leaf("c-success", "success"),
    ]);
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    expect(ctx.log).toEqual(["a-fail", "b-success"]);
  });

  it("sequence stops at failure or running and succeeds when all succeed", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    const tree = sequence([leaf("a", "success"), leaf("b", "failure"), leaf("c", "success")]);
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    expect(ctx.log).toEqual(["a", "b"]);

    const ctx2: TestCtx = { tick: 0, log: [] };
    const running = sequence([leaf("a", "success"), leaf("b", "running"), leaf("c", "success")]);
    expect(tickBehaviorTree(running, ctx2)).toBe("running");
    expect(ctx2.log).toEqual(["a", "b"]);

    const ctx3: TestCtx = { tick: 0, log: [] };
    const ok = sequence([leaf("a", "success"), leaf("b", "success")]);
    expect(tickBehaviorTree(ok, ctx3)).toBe("success");
    expect(ctx3.log).toEqual(["a", "b"]);
    expect(tickBehaviorTree(sequence([]), ctx3)).toBe("success");
  });

  it("supports nested selectors/sequences and is reactive between ticks", () => {
    const ctx: TestCtx = { tick: 0, log: [], flags: { urgent: false } };
    const tree = selector([
      sequence([
        condition<TestCtx>("urgent?", (c) => c.flags?.urgent === true),
        leaf("handle-urgent", "running"),
      ]),
      leaf("normal", "success"),
    ]);
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    expect(ctx.log).toEqual(["normal"]);
    ctx.log = [];
    ctx.flags!.urgent = true;
    expect(tickBehaviorTree(tree, ctx)).toBe("running");
    expect(ctx.log).toEqual(["handle-urgent"]);
    ctx.log = [];
    ctx.flags!.urgent = false;
    // Reactive: higher-priority branch failing lets the lower branch run again.
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    expect(ctx.log).toEqual(["normal"]);
  });

  it("inverter and succeeder decorators transform child results", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    expect(tickBehaviorTree(inverter(leaf("ok", "success")), ctx)).toBe("failure");
    expect(tickBehaviorTree(inverter(leaf("no", "failure")), ctx)).toBe("success");
    expect(tickBehaviorTree(inverter(leaf("run", "running")), ctx)).toBe("running");
    expect(tickBehaviorTree(succeeder(leaf("no", "failure")), ctx)).toBe("success");
    expect(tickBehaviorTree(succeeder(leaf("ok", "success")), ctx)).toBe("success");
  });

  it("cooldown arms only on child success and blocks until tick reaches readyAt", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    const child = leaf("work", "success");
    const tree = cooldown(child, 10);
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    ctx.tick = 5;
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    ctx.tick = 9;
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    ctx.tick = 10;
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    // Armed again until tick 20.
    ctx.tick = 19;
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    ctx.tick = 20;
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    expect(ctx.log).toEqual(["work", "work", "work"]);
  });

  it("cooldown does not arm on failure or running, and reset clears it", () => {
    let status: "success" | "failure" | "running" = "failure";
    const ctx: TestCtx = { tick: 0, log: [] };
    const tree = cooldown(action("flaky", () => status), 10);
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    ctx.tick = 3;
    status = "running";
    expect(tickBehaviorTree(tree, ctx)).toBe("running");
    ctx.tick = 4;
    status = "success";
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    ctx.tick = 5;
    expect(tickBehaviorTree(tree, ctx)).toBe("failure");
    resetBehaviorTree(tree);
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    expect(() => cooldown(leaf("x", "success"), -1)).toThrow();
  });

  it("cooldown gates a branch inside a selector (reactive re-evaluation)", () => {
    const ctx: TestCtx = { tick: 0, log: [] };
    const tree = selector(
      [
        cooldown(condition("ready", () => true), 20),
        leaf("fallback", "success"),
      ],
      "root",
    );
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    ctx.tick = 1;
    // Cooldown blocks the condition; selector falls through to fallback.
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
    ctx.tick = 20;
    expect(tickBehaviorTree(tree, ctx)).toBe("success");
  });
});
