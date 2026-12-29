/**
 * Small deterministic reactive behavior-tree engine for the town game.
 *
 * Semantics:
 * - `success` / `failure` / `running` statuses (classic BT).
 * - `selector` returns the first child that does not fail; `sequence` fails on
 *   the first failing child and stops at a running child.
 * - Evaluation is **reactive**: selectors/sequences do not remember a
 *   "running child" between ticks, so higher-priority branches can preempt
 *   lower ones immediately (urgent needs, weather, AI directives). Actions keep
 *   their own progress in the game state/blackboard.
 * - `cooldown` decorator fails until `tick >= readyAtTick`; it arms only when
 *   its child returns `success`.
 * - Nodes are stateful only where documented (cooldown) and otherwise pure
 *   functions of the shared blackboard (`ctx.tick` is the logical clock).
 */

export type BtStatus = "success" | "failure" | "running";

export interface BtContext {
  tick: number;
}

export interface BtNode<T extends BtContext = BtContext> {
  readonly name: string;
  tick(ctx: T): BtStatus;
  reset?(): void;
}

export function action<T extends BtContext>(
  name: string,
  fn: (ctx: T) => BtStatus,
): BtNode<T> {
  return {
    name,
    tick: fn,
  };
}

export function condition<T extends BtContext>(
  name: string,
  predicate: (ctx: T) => boolean,
): BtNode<T> {
  return {
    name,
    tick: (ctx) => (predicate(ctx) ? "success" : "failure"),
  };
}

export function selector<T extends BtContext>(
  children: readonly BtNode<T>[],
  name = "selector",
): BtNode<T> {
  if (children.length === 0) {
    return { name, tick: () => "failure" };
  }
  return {
    name,
    tick(ctx) {
      for (const child of children) {
        const status = child.tick(ctx);
        if (status !== "failure") return status;
      }
      return "failure";
    },
    reset() {
      for (const child of children) child.reset?.();
    },
  };
}

export function sequence<T extends BtContext>(
  children: readonly BtNode<T>[],
  name = "sequence",
): BtNode<T> {
  if (children.length === 0) {
    return { name, tick: () => "success" };
  }
  return {
    name,
    tick(ctx) {
      for (const child of children) {
        const status = child.tick(ctx);
        if (status !== "success") return status;
      }
      return "success";
    },
    reset() {
      for (const child of children) child.reset?.();
    },
  };
}

export function inverter<T extends BtContext>(
  child: BtNode<T>,
  name = `inverter(${child.name})`,
): BtNode<T> {
  return {
    name,
    tick(ctx) {
      const status = child.tick(ctx);
      if (status === "success") return "failure";
      if (status === "failure") return "success";
      return "running";
    },
    reset() {
      child.reset?.();
    },
  };
}

/** Always returns success after ticking the child (finally-style decorator). */
export function succeeder<T extends BtContext>(
  child: BtNode<T>,
  name = `succeeder(${child.name})`,
): BtNode<T> {
  return {
    name,
    tick(ctx) {
      child.tick(ctx);
      return "success";
    },
    reset() {
      child.reset?.();
    },
  };
}

/**
 * Cooldown decorator: while `ctx.tick < readyAtTick` returns failure without
 * ticking the child. When the child returns success, arms until
 * `ctx.tick + cooldownTicks`.
 */
export function cooldown<T extends BtContext>(
  child: BtNode<T>,
  cooldownTicks: number,
  name = `cooldown(${child.name})`,
): BtNode<T> {
  if (!Number.isFinite(cooldownTicks) || cooldownTicks < 0) {
    throw new Error(`cooldown: cooldownTicks must be a finite number >= 0, got ${cooldownTicks}`);
  }
  let readyAtTick = Number.NEGATIVE_INFINITY;
  return {
    name,
    tick(ctx) {
      if (ctx.tick < readyAtTick) return "failure";
      const status = child.tick(ctx);
      if (status === "success") readyAtTick = ctx.tick + cooldownTicks;
      return status;
    },
    reset() {
      readyAtTick = Number.NEGATIVE_INFINITY;
      child.reset?.();
    },
  };
}

/** Evaluate a behavior tree for one tick. */
export function tickBehaviorTree<T extends BtContext>(root: BtNode<T>, ctx: T): BtStatus {
  return root.tick(ctx);
}

/** Reset stateful nodes in a tree (cooldowns etc.). */
export function resetBehaviorTree<T extends BtContext>(root: BtNode<T>): void {
  root.reset?.();
}
