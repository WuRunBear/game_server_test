interface Source {
  observe(): { day: number } | undefined;
  submit(day: number, answer: unknown): boolean;
}

export interface AdvisorOptions {
  url: string;
  model: string;
  timeoutMs?: number;
  pollMs?: number;
  onDecision?(day: number, result: "accepted" | "rejected" | "late" | "timeout" | "unavailable"): void;
}

const instruction = '你是巡林员。根据附近的草量和林冠，从 options 里选择一块地清草维护防火带，'
  + '也可以休息。只返回 JSON，格式为 {"action":"clear","target":"h123"}（用所选地块的 id 替换 h123）'
  + ' 或 {"action":"rest"}。';

async function ask(url: URL, model: string, view: object, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: instruction }, { role: "user", content: JSON.stringify(view) }],
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }

  // Bound the work done on the world clock's event loop, including chunked responses.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) return;
    chunks.push(chunk);
  }
  const content = JSON.parse(Buffer.concat(chunks).toString())?.choices?.[0]?.message?.content;
  if (typeof content === "string") return JSON.parse(content);
}

/** Poll outside World.step. The world owns the decision window and validates every proposed action. */
export function startAdvisor(source: Source, options: AdvisorOptions): () => void {
  const { url, model, timeoutMs = 8000, pollMs = 250, onDecision } = options;
  const endpoint = URL.canParse(url) && new URL(url);
  if (!endpoint || !url.startsWith("http://") || endpoint.username || endpoint.password
      || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
    throw new Error("Advisor requires a loopback HTTP URL without credentials");
  }
  if (!model.trim() || ![timeoutMs, pollMs].every(ms => Number.isInteger(ms) && ms > 0 && ms <= 2147483647)) {
    throw new Error("Invalid advisor model or timing");
  }

  const lifetime = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let lastDay: number | undefined;
  const poll = async () => {
    try {
      const view = source.observe();
      if (!view || view.day === lastDay) return;
      const { day } = view;
      lastDay = day;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]);
      const answer = await ask(endpoint, model, view, signal).catch(() => undefined);
      if (lifetime.signal.aborted) return;
      if (signal.aborted) onDecision?.(day, "timeout");
      else if (answer === undefined) onDecision?.(day, "unavailable");
      else if (source.observe()?.day !== day) onDecision?.(day, "late");
      else {
        const accepted = source.submit(day, answer);
        onDecision?.(day, accepted ? "accepted" : "rejected");
      }
    } catch {
      // A failed controller callback must not terminate the world or leak request data.
      console.warn("Ranger controller callback failed");
    } finally {
      if (!lifetime.signal.aborted) timer = setTimeout(poll, pollMs);
    }
  };
  void poll();
  return () => {
    clearTimeout(timer);
    lifetime.abort();
  };
}
