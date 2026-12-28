/** The model endpoint belongs to the controller process alone. */
export interface AdvisorOptions {
  url: string;
  model: string;
  timeoutMs?: number;
}

const instruction = '你是巡林员。根据附近的草量和林冠，从 options 里选择一块地清草维护防火带，也可以休息。'
  + '如果有 offer，offer.target 是玩家承诺负责的地块。你选择清理另一格就表示同意分工，选择同一格或休息就表示拒绝。'
  + 'offer.previous 为 kept 表示上次已履约，unconfirmed 表示未确认，不能据此断定违约，null 表示没有记录。'
  + '只返回 JSON，格式为 {"action":"clear","target":"h123"}（用所选地块的 id 替换 h123）或 {"action":"rest"}。';

export function loopbackUrl(value: string, protocol: "http" | "ws"): URL {
  const url = URL.canParse(value) && new URL(value);
  if (!url || !value.startsWith(protocol + "://") || url.username || url.password || url.href.includes("#")
      || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    const name = protocol === "http" ? "RANGER_URL" : "WORLD_URL";
    throw new Error(name + " must be a loopback " + protocol + ":// URL without credentials or fragments");
  }
  return url;
}

async function ask(url: URL, model: string, view: object, signal: AbortSignal): Promise<object | undefined> {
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
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024) return;
    chunks.push(chunk);
  }
  const content = JSON.parse(Buffer.concat(chunks).toString())?.choices?.[0]?.message?.content;
  if (typeof content !== "string") return;
  const answer: unknown = JSON.parse(content);
  if (answer && typeof answer === "object" && !Array.isArray(answer)) return answer;
}

export function createAdvisor({ url, model, timeoutMs = 8000 }: AdvisorOptions) {
  const endpoint = loopbackUrl(url, "http");
  if (!model.trim()) throw new Error("RANGER_MODEL must not be empty");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error("Invalid model timeout");
  }
  return async (view: object, cancel: AbortSignal) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]);
    const answer = await ask(endpoint, model, view, signal).catch(() => undefined);
    if (cancel.aborted) return "cancelled";
    if (signal.aborted) return "timeout";
    return answer ?? "unavailable";
  };
}
