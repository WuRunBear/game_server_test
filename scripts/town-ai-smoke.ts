/**
 * Live smoke helper for the town AI admin runtime command (`ai`).
 *
 * Connects to a running server as an authenticated admin account (token via
 * the TOWN_AI_SMOKE_TOKEN environment variable; never printed), exercises
 * status / set / assign / pause / resume / unassign, and prints a JSON summary
 * with stats, sample directives/plans and budget/circuit status. It never
 * prints API keys, tokens or provider base URLs.
 *
 * Usage:
 *   TOWN_AI_SMOKE_TOKEN=... pnpm exec tsx scripts/town-ai-smoke.ts \
 *     --url ws://127.0.0.1:3300 --assign r01,r02 --seconds 12
 */
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "../src/protocol/messages.js";

interface SmokeOptions {
  url: string;
  assign: string;
  seconds: number;
  intervalMs: number;
  maxOutputTokens: number;
  pauseSeconds: number;
  badModelProbe: boolean;
  badModel: string;
}

function parseArgs(argv: readonly string[]): SmokeOptions {
  const options: SmokeOptions = {
    url: "ws://127.0.0.1:3300",
    assign: "r01,r02",
    seconds: 12,
    intervalMs: 1500,
    maxOutputTokens: 300,
    pauseSeconds: 2,
    badModelProbe: false,
    badModel: "invalid-model-smoke-probe",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    const requireValue = (): string => {
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return next;
    };
    if (arg === "--url") options.url = requireValue();
    else if (arg === "--assign") options.assign = requireValue();
    else if (arg === "--seconds") options.seconds = positiveNumber(arg, requireValue(), true);
    else if (arg === "--interval-ms") options.intervalMs = positiveNumber(arg, requireValue(), true);
    else if (arg === "--max-output-tokens") {
      options.maxOutputTokens = positiveNumber(arg, requireValue(), true);
    } else if (arg === "--pause-seconds") {
      options.pauseSeconds = positiveNumber(arg, requireValue(), false);
    } else if (arg === "--bad-model-probe") {
      options.badModelProbe = true;
    } else if (arg === "--bad-model") {
      options.badModel = requireValue();
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: TOWN_AI_SMOKE_TOKEN=... tsx scripts/town-ai-smoke.ts [--url ws://127.0.0.1:3300] [--assign r01,r02] [--seconds 12] [--interval-ms 1500] [--max-output-tokens 300] [--pause-seconds 2] [--bad-model-probe] [--bad-model invalid-model-smoke-probe]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(options.intervalMs) || options.intervalMs < 10) {
    throw new Error("--interval-ms must be an integer >= 10");
  }
  if (!Number.isInteger(options.maxOutputTokens) || options.maxOutputTokens < 16 || options.maxOutputTokens > 1024) {
    throw new Error("--max-output-tokens must be an integer in 16..1024");
  }
  return options;
}

function positiveNumber(name: string, raw: string, integer: boolean): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SmokeClient {
  welcome: Record<string, unknown>;
  status: Record<string, unknown>;
  modelLabel: string;
  command(payload: unknown): Promise<Record<string, any>>;
  sampleResidents(): Array<Record<string, unknown>>;
  close(): void;
}

async function connect(url: string): Promise<SmokeClient> {
  const token = process.env.TOWN_AI_SMOKE_TOKEN;
  const ws = new WebSocket(url);
  const entities = new Map<string, any>();
  const pending = new Map<
    string,
    { resolve: (value: Record<string, any>) => void; reject: (err: Error) => void }
  >();
  let requestSeq = 0;
  let welcomeResolve: ((value: Record<string, unknown>) => void) | null = null;
  let welcomeReject: ((err: Error) => void) | null = null;
  const welcomePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    welcomeResolve = resolve;
    welcomeReject = reject;
  });

  ws.on("message", (data) => {
    let message: Record<string, any>;
    try {
      message = JSON.parse(data.toString()) as Record<string, any>;
    } catch {
      return;
    }
    if (message.type === "welcome") {
      welcomeResolve?.(message);
      return;
    }
    if (message.type === "reject" || message.type === "error") {
      const error = new Error(String(message.reason ?? message.code ?? message.message ?? "server error"));
      welcomeReject?.(error);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      return;
    }
    if (message.type === "commandResult") {
      const entry = pending.get(String(message.requestId));
      if (entry !== undefined && message.ok === false) {
        pending.delete(String(message.requestId));
        entry.reject(new Error(`command failed: ${String(message.error)}`));
      }
      return;
    }
    if (message.type !== "state") return;
    if (message.full === true) entities.clear();
    for (const eid of message.remove ?? []) entities.delete(String(eid));
    for (const [eid, entity] of Object.entries(message.upsert ?? {})) {
      if (entity === null || typeof entity !== "object") continue;
      const current = entities.get(eid);
      entities.set(eid, {
        ...(current ?? {}),
        ...(entity as Record<string, unknown>),
        components: {
          ...((current?.components as Record<string, unknown> | undefined) ?? {}),
          ...(((entity as Record<string, unknown>).components as Record<string, unknown> | undefined) ?? {}),
        },
      });
    }
    for (const event of message.events ?? []) {
      if (event?.name !== "ai") continue;
      const payload = event.payload as Record<string, any>;
      const requestId = payload?.requestId;
      // Responses match by order: resolve the oldest pending request when
      // requestId is absent (events are tagged below before sending).
      const entry = requestId !== undefined ? pending.get(String(requestId)) : undefined;
      if (entry !== undefined) {
        pending.delete(String(requestId));
        entry.resolve(payload);
      } else if (pending.size > 0) {
        const [key, first] = pending.entries().next().value as [string, { resolve: (v: any) => void }];
        pending.delete(key);
        first.resolve(payload);
      }
    }
  });

  ws.on("error", (err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    welcomeReject?.(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });
  const hello: Record<string, unknown> = {
    type: "hello",
    protocol: PROTOCOL_VERSION,
    ...(token !== undefined && token.length > 0 ? { token } : {}),
  };
  ws.send(JSON.stringify(hello));
  const welcome = await Promise.race([
    welcomePromise,
    sleep(5000).then(() => {
      throw new Error("timed out waiting for welcome");
    }),
  ]);

  const command = (payload: unknown): Promise<Record<string, any>> => {
    requestSeq += 1;
    const requestId = `smoke-${requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(requestId)) {
          reject(new Error(`timed out waiting for ai ${String((payload as any)?.action)}`));
        }
      }, 8000);
      const settleResolve = (value: Record<string, any>): void => {
        clearTimeout(timer);
        resolve(value);
      };
      const settleReject = (error: Error): void => {
        clearTimeout(timer);
        reject(error);
      };
      pending.set(requestId, { resolve: settleResolve, reject: settleReject });
      // The server `ai` event does not echo requestId; sequential commands
      // resolve the oldest pending entry in send order (see fallback above).
      ws.send(JSON.stringify({ type: "command", name: "ai", payload, requestId }));
    });
  };

  const statusResult = await command({ action: "status" });
  if (statusResult?.ok !== true) {
    throw new Error(`status failed: ${String(statusResult?.error ?? statusResult?.reason ?? "unknown")}`);
  }
  const initialStatus = statusResult.status as Record<string, any>;
  return {
    welcome,
    status: initialStatus,
    modelLabel: String(initialStatus?.config?.model ?? ""),
    command,
    sampleResidents: () => {
      const out: Array<Record<string, unknown>> = [];
      for (const entity of entities.values()) {
        if (entity?.kind !== "resident") continue;
        const info = entity.components?.ResidentInfo;
        if (info === undefined) continue;
        const directive = entity.components?.ResidentDirective;
        const plan = entity.components?.ResidentAIPlan;
        const state = entity.components?.ResidentState;
        if (directive === undefined && plan === undefined) continue;
        out.push({
          id: info.id,
          brain: state?.brain ?? "bt",
          directive: directive ?? null,
          plan:
            plan !== undefined
              ? {
                  goal: plan.goal,
                  index: plan.index,
                  totalSteps: plan.steps?.length ?? 0,
                  currentStep: plan.steps?.[plan.index] ?? null,
                }
              : null,
        });
        if (out.length >= 6) break;
      }
      return out;
    },
    close: () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const client = await connect(options.url);
  const summary: Record<string, unknown> = {
    url: options.url,
    model: client.modelLabel,
    initial: {
      paused: client.status.paused,
      assignedEntityIds: client.status.assignedEntityIds,
      timerScheduled: client.status.timerScheduled,
      config: {
        model: (client.status.config as any)?.model,
        reasoningEffort: (client.status.config as any)?.reasoningEffort,
        baseUrlConfigured: (client.status.config as any)?.baseUrlConfigured,
        apiKeyConfigured: (client.status.config as any)?.apiKeyConfigured,
        maxRequestsPerDay: (client.status.config as any)?.maxRequestsPerDay,
        maxRequestsPerResidentPerDay: (client.status.config as any)?.maxRequestsPerResidentPerDay,
        maxPlanSteps: (client.status.config as any)?.maxPlanSteps,
      },
    },
  };
  try {
    const setResult = await client.command({
      action: "set",
      config: {
        intervalMs: options.intervalMs,
        maxConcurrency: 2,
        maxOutputTokens: options.maxOutputTokens,
      },
    });
    summary.set = setResult.ok === true ? { ok: true, changedKeys: setResult.changedKeys } : setResult;
    const assignResult = await client.command({ action: "assign", residents: options.assign });
    summary.assign = {
      ok: assignResult.ok === true,
      assigned: assignResult.assigned,
      assignedEntityIds: assignResult.assignedEntityIds,
      unknown: assignResult.unknown,
    };
    await sleep(options.seconds * 1000);
    const activeStatus = await client.command({ action: "status" });
    summary.active = {
      stats: activeStatus.status?.stats,
      circuit: activeStatus.status?.circuit,
      budgets: activeStatus.status?.budgets,
    };
    summary.samples = client.sampleResidents();

    const pauseResult = await client.command({ action: "pause" });
    summary.pause = {
      ok: pauseResult.ok === true,
      paused: pauseResult.status?.paused,
      requestsAtPause: pauseResult.status?.stats?.requests,
      timerScheduled: pauseResult.status?.timerScheduled,
    };
    await sleep(options.pauseSeconds * 1000);
    const pausedStatus = await client.command({ action: "status" });
    summary.duringPause = {
      paused: pausedStatus.status?.paused,
      requests: pausedStatus.status?.stats?.requests,
      skipped: pausedStatus.status?.stats?.skipped,
    };

    const resumeResult = await client.command({ action: "resume" });
    summary.resume = {
      ok: resumeResult.ok === true,
      paused: resumeResult.status?.paused,
      timerScheduled: resumeResult.status?.timerScheduled,
    };
    await sleep(Math.max(2, Math.ceil(options.intervalMs / 1000) + 1) * 1000);
    const afterResumeStatus = await client.command({ action: "status" });
    summary.afterResume = {
      requests: afterResumeStatus.status?.stats?.requests,
      ok: afterResumeStatus.status?.stats?.ok,
      invalid: afterResumeStatus.status?.stats?.invalid,
      errors: afterResumeStatus.status?.stats?.errors,
      tokens: {
        prompt: afterResumeStatus.status?.stats?.promptTokens,
        completion: afterResumeStatus.status?.stats?.completionTokens,
        total: afterResumeStatus.status?.stats?.totalTokens,
      },
      planSteps: afterResumeStatus.status?.stats?.planSteps,
      planCompletions: afterResumeStatus.status?.stats?.planCompletions,
    };

    if (options.badModelProbe) {
      const initialConfig = client.status.config as Record<string, any>;
      const beforeProbe = await client.command({ action: "status" });
      const beforeStats = beforeProbe.status?.stats;
      // Ensure at least one resident is assigned for the probe.
      if ((beforeProbe.status?.assignedEntityIds ?? []).length === 0) {
        await client.command({ action: "assign", residents: options.assign });
      }
      await client.command({
        action: "set",
        config: {
          model: options.badModel,
          intervalMs: Math.min(options.intervalMs, 1000),
          maxConsecutiveFailures: 2,
          circuitCooldownMs: 5000,
        },
      });
      await sleep(4000);
      const badStatus = await client.command({ action: "status" });
      summary.badModelProbe = {
        model: badStatus.status?.config?.model,
        stats: {
          requests: badStatus.status?.stats?.requests,
          ok: badStatus.status?.stats?.ok,
          invalid: badStatus.status?.stats?.invalid,
          errors: badStatus.status?.stats?.errors,
          fallbacks: badStatus.status?.stats?.fallbacks,
          skipped: badStatus.status?.stats?.skipped,
        },
        circuit: badStatus.status?.circuit,
      };
      await client.command({
        action: "set",
        config: {
          model: String(initialConfig.model ?? ""),
          reasoningEffort: initialConfig.reasoningEffort ?? null,
          intervalMs: options.intervalMs,
          maxConsecutiveFailures: 5,
          circuitCooldownMs: 30_000,
        },
      });
      await client.command({ action: "resume" });
      let recoveredStatus = await client.command({ action: "status" });
      const deadline = Date.now() + 15_000;
      while (
        Date.now() < deadline &&
        (recoveredStatus.status?.stats?.ok ?? 0) <= (beforeStats?.ok ?? 0)
      ) {
        await sleep(1000);
        recoveredStatus = await client.command({ action: "status" });
      }
      summary.recoveredProbe = {
        model: recoveredStatus.status?.config?.model,
        reasoningEffort: recoveredStatus.status?.config?.reasoningEffort,
        requests: recoveredStatus.status?.stats?.requests,
        ok: recoveredStatus.status?.stats?.ok,
        errors: recoveredStatus.status?.stats?.errors,
        circuit: recoveredStatus.status?.circuit,
        okDelta: (recoveredStatus.status?.stats?.ok ?? 0) - (beforeStats?.ok ?? 0),
      };
    }

    const unassignResult = await client.command({ action: "unassign", residents: "all" });
    summary.unassign = {
      ok: unassignResult.ok === true,
      assigned: unassignResult.assigned,
      removed: unassignResult.removed,
    };
    const finalStatus = await client.command({ action: "status" });
    summary.final = {
      assignedEntityIds: finalStatus.status?.assignedEntityIds,
      timerScheduled: finalStatus.status?.timerScheduled,
      stats: finalStatus.status?.stats,
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
