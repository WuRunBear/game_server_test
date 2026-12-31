/**
 * Static file server + live trace tail API for the evolution observer.
 *
 * Serves the repository root on http://127.0.0.1:5174 by default (no build
 * step, Node built-ins only) and adds:
 *
 *   GET /api/trace?path=<root-relative path>&offset=<bytes>
 *
 * which returns the raw bytes from `offset` to the current end of the file.
 * Appended trace data can be polled incrementally; when the requested offset
 * is past the current file size (truncated/restarted file) the server responds
 * with `X-Reset: 1` and the whole file from byte 0.
 *
 *   GET /api/history?path=<root-relative dir>
 *
 * returns the `index.json` of a per-day town history directory (days list
 * with counts/counters) for the observer's history day selector.
 *
 * Usage:
 *   pnpm serve:observer [--port 5174] [--host 127.0.0.1] [--root .]
 */
import { createReadStream, realpathSync, statSync } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 5174;
export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".ndjson": "application/x-ndjson; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
};

export interface ObserverServerOptions {
  host?: string;
  port?: number;
  root?: string;
}

export interface ObserverServer {
  server: Server;
  host: string;
  port: number;
  root: string;
}

export interface ObserverServerHandle extends ObserverServer {
  url: string;
  close(): Promise<void>;
}

interface ParsedRequestUrl {
  pathname: string;
  query: URLSearchParams;
}

function validateHost(host: string): string {
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new Error("host must be a non-empty string");
  }
  const trimmed = host.trim();
  if (/\s/.test(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid host: ${host}`);
  }
  return trimmed;
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(port)} (expected an integer in 0..65535)`);
  }
  return port;
}

function validateRoot(root: string): string {
  if (typeof root !== "string" || root.trim().length === 0) {
    throw new Error("root must be a non-empty path");
  }
  const resolved = resolve(root);
  let info;
  try {
    info = statSync(resolved);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Root directory does not exist: ${resolved} (${reason})`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Root path is not a directory: ${resolved}`);
  }
  return resolved;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function parseRequestUrl(rawUrl: string | undefined): ParsedRequestUrl | string {
  const raw = rawUrl ?? "/";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      return { pathname: url.pathname, query: url.searchParams };
    } catch {
      return "Invalid request URL";
    }
  }
  const queryIndex = raw.indexOf("?");
  const rawPath = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const query = new URLSearchParams(queryIndex === -1 ? "" : raw.slice(queryIndex + 1));
  if (!rawPath.startsWith("/")) return "Invalid request URL";
  return { pathname: rawPath, query };
}

function sendBuffer(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer,
): void {
  const headOnly = req.method === "HEAD";
  res.writeHead(status, {
    ...headers,
    "Content-Length": String(body.length),
  });
  res.end(headOnly ? undefined : body);
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  sendBuffer(req, res, status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  }, body);
}

function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(message, "utf8");
  sendBuffer(req, res, status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  }, body);
}

/** Reject traversal in both raw and percent-encoded forms. */
function containsTraversal(rawPath: string): boolean {
  let current = rawPath;
  for (let round = 0; round < 3; round += 1) {
    if (current.includes("\0")) return true;
    const parts = current.replace(/\\/g, "/").split("/");
    if (parts.some((part) => part === "..")) return true;
    if (!current.includes("%")) break;
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      break;
    }
    if (decoded === current) break;
    current = decoded;
  }
  return false;
}

async function handleTraceApi(
  req: IncomingMessage,
  res: ServerResponse,
  query: URLSearchParams,
  root: string,
  rootReal: string,
): Promise<void> {
  const rawPath = query.get("path");
  if (rawPath === null || rawPath.length === 0 || rawPath.trim().length === 0) {
    sendJson(req, res, 400, { error: "Missing path query parameter" });
    return;
  }
  if (rawPath.includes("\0") || containsTraversal(rawPath)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }

  const offsetRaw = query.get("offset");
  let offset = 0;
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw)) {
      sendJson(req, res, 400, { error: `Invalid offset: ${offsetRaw}` });
      return;
    }
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset)) {
      sendJson(req, res, 400, { error: `Invalid offset: ${offsetRaw}` });
      return;
    }
  }

  const relativePath = rawPath.replace(/^\/+/, "");
  const candidate = resolve(root, relativePath);
  if (!isInsideRoot(root, candidate)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }

  let realPath: string;
  try {
    realPath = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      sendJson(req, res, 404, { error: `Trace file not found: ${rawPath}` });
      return;
    }
    throw err;
  }
  if (!isInsideRoot(rootReal, realPath)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }

  let handle;
  try {
    handle = await open(realPath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      sendJson(req, res, 404, { error: `Trace file not found: ${rawPath}` });
      return;
    }
    throw err;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      sendJson(req, res, 404, { error: `Trace file not found: ${rawPath}` });
      return;
    }
    const fileSize = info.size;
    const reset = offset > fileSize;
    const start = reset ? 0 : offset;
    const length = Math.max(0, fileSize - start);
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, start + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const body = total === length ? buffer : buffer.subarray(0, total);
    const endOffset = start + total;
    const headers: Record<string, string> = {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Start-Offset": String(start),
      "X-End-Offset": String(endOffset),
      "X-File-Size": String(fileSize),
    };
    if (reset) headers["X-Reset"] = "1";
    sendBuffer(req, res, 200, headers, body);
  } finally {
    await handle.close();
  }
}

async function handleHistoryApi(
  req: IncomingMessage,
  res: ServerResponse,
  query: URLSearchParams,
  root: string,
  rootReal: string,
): Promise<void> {
  const rawPath = query.get("path");
  if (rawPath === null || rawPath.length === 0 || rawPath.trim().length === 0) {
    sendJson(req, res, 400, { error: "Missing path query parameter" });
    return;
  }
  if (rawPath.includes("\0") || containsTraversal(rawPath)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }
  const relativePath = rawPath.replace(/^\/+/, "");
  const candidate = resolve(root, relativePath);
  if (!isInsideRoot(root, candidate)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }
  let realDir: string;
  try {
    realDir = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      sendJson(req, res, 404, { error: `History directory not found: ${rawPath}` });
      return;
    }
    throw err;
  }
  if (!isInsideRoot(rootReal, realDir)) {
    sendJson(req, res, 403, { error: "Path escapes the served root" });
    return;
  }
  const indexPath = resolve(realDir, "index.json");
  let text: string;
  try {
    const info = await stat(indexPath);
    if (!info.isFile()) {
      sendJson(req, res, 404, { error: `History index not found: ${rawPath}` });
      return;
    }
    text = await readFile(indexPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      sendJson(req, res, 404, { error: `History index not found: ${rawPath}` });
      return;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    sendJson(req, res, 422, {
      error: `Invalid history index JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(req, res, 422, { error: "History index must be a JSON object" });
    return;
  }
  const index = parsed as Record<string, unknown>;
  if (!Array.isArray(index.days)) {
    sendJson(req, res, 422, { error: "History index is missing a days array" });
    return;
  }
  const body = Buffer.from(JSON.stringify(index), "utf8");
  sendBuffer(req, res, 200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }, body);
}

async function handleStatic(
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
  root: string,
  rootReal: string,
): Promise<void> {
  if (rawPath.includes("\0")) {
    sendText(req, res, 400, "Bad request");
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    sendText(req, res, 400, "Bad request");
    return;
  }
  if (decoded.includes("\0")) {
    sendText(req, res, 400, "Bad request");
    return;
  }
  if (containsTraversal(decoded)) {
    sendText(req, res, 403, "Forbidden");
    return;
  }
  const relativePath = decoded.replace(/^\/+/, "");
  const candidate = resolve(root, relativePath);
  if (!isInsideRoot(root, candidate)) {
    sendText(req, res, 403, "Forbidden");
    return;
  }

  let realPath: string;
  try {
    realPath = await realpath(candidate);
  } catch {
    sendText(req, res, 404, "Not found");
    return;
  }
  if (!isInsideRoot(rootReal, realPath)) {
    sendText(req, res, 403, "Forbidden");
    return;
  }

  let info;
  try {
    info = await stat(realPath);
  } catch {
    sendText(req, res, 404, "Not found");
    return;
  }
  if (!info.isFile()) {
    sendText(req, res, 404, "Not found");
    return;
  }

  const contentType = MIME_TYPES[extname(realPath).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(info.size),
    "Cache-Control": "no-store",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(realPath), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  rootReal: string,
): Promise<void> {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    sendJson(req, res, 405, { error: "Method not allowed" }, { Allow: "GET, HEAD" });
    return;
  }

  const parsed = parseRequestUrl(req.url);
  if (typeof parsed === "string") {
    sendText(req, res, 400, parsed);
    return;
  }

  if (parsed.pathname === "/api/trace") {
    await handleTraceApi(req, res, parsed.query, root, rootReal);
    return;
  }
  if (parsed.pathname === "/api/history") {
    await handleHistoryApi(req, res, parsed.query, root, rootReal);
    return;
  }
  if (parsed.pathname.startsWith("/api/")) {
    sendJson(req, res, 404, { error: "Not found" });
    return;
  }
  await handleStatic(req, res, parsed.pathname, root, rootReal);
}

/**
 * Create (but do not start) an observer HTTP server. Call `server.listen`
 * yourself or prefer `startObserverServer`.
 */
export function createObserverServer(options: ObserverServerOptions = {}): ObserverServer {
  const host = validateHost(options.host ?? DEFAULT_HOST);
  const port = validatePort(options.port ?? DEFAULT_PORT);
  const root = validateRoot(options.root ?? DEFAULT_ROOT);
  const rootReal = realpathSync(root);
  const server = createServer((req, res) => {
    void handleRequest(req, res, root, rootReal).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(req, res, 500, { error: `Internal server error: ${message}` });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });
  return { server, host, port, root };
}

function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** Start an observer server and resolve once it is listening. */
export async function startObserverServer(
  options: ObserverServerOptions = {},
): Promise<ObserverServerHandle> {
  const created = createObserverServer(options);
  const { server, host, root } = created;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      const detail = err.code ? `${err.code}: ${err.message}` : err.message;
      rejectPromise(new Error(`Failed to listen on ${host}:${created.port} (${detail})`));
    };
    const onListening = () => {
      server.off("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(created.port, host);
  });
  server.on("error", () => {
    // Avoid crashing on late socket errors; request-level failures are handled.
  });
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : created.port;
  const url = `http://${formatHostForUrl(host)}:${port}`;
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = new Promise<void>((resolvePromise, rejectPromise) => {
      if (!server.listening) {
        resolvePromise();
        return;
      }
      server.close((err) => {
        if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
          rejectPromise(err);
        } else {
          resolvePromise();
        }
      });
      server.closeAllConnections?.();
    }).finally(() => {
      // Keep the resolved close promise cached for idempotent calls.
    });
    return closing;
  };
  return {
    server,
    host,
    port,
    root,
    url,
    close,
  };
}

export interface CliOptions {
  host: string;
  port: number;
  root: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliOptions | string {
  const opts: CliOptions = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    root: DEFAULT_ROOT,
    help: false,
  };
  const readValue = (flag: string, inline: string | undefined, index: number): { value: string; next: number } | string => {
    if (inline !== undefined) {
      if (inline.length === 0) return `Invalid ${flag}: (empty)`;
      return { value: inline, next: index };
    }
    const value = argv[index + 1];
    if (value === undefined || value.length === 0) return `Invalid ${flag}: (missing)`;
    return { value, next: index + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    const eqIndex = arg.indexOf("=");
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);
    if (flag === "--port") {
      const read = readValue("--port", inline, i);
      if (typeof read === "string") return read;
      i = read.next;
      if (!/^\d+$/.test(read.value)) return `Invalid --port: ${read.value}`;
      const port = Number(read.value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return `Invalid --port: ${read.value} (expected 0..65535)`;
      }
      opts.port = port;
    } else if (flag === "--host") {
      const read = readValue("--host", inline, i);
      if (typeof read === "string") return read;
      i = read.next;
      try {
        opts.host = validateHost(read.value);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    } else if (flag === "--root") {
      const read = readValue("--root", inline, i);
      if (typeof read === "string") return read;
      i = read.next;
      const resolved = resolve(read.value);
      try {
        if (!statSync(resolved).isDirectory()) return `Invalid --root: not a directory: ${resolved}`;
      } catch {
        return `Invalid --root: directory does not exist: ${resolved}`;
      }
      opts.root = resolved;
    } else {
      return `Unknown argument: ${arg}`;
    }
  }
  return opts;
}

export function usage(): string {
  return [
    "Usage: pnpm serve:observer [options]",
    "",
    "Serves the repository root plus GET /api/trace?path=<file>&offset=<bytes>",
    "for live-following evolution traces and GET /api/history?path=<dir> for",
    "per-day town history indexes in clients/observer/index.html.",
    "",
    "Options:",
    `  --host <addr>   Bind address (default ${DEFAULT_HOST})`,
    `  --port <n>      Listen port 0..65535 (default ${DEFAULT_PORT})`,
    "  --root <dir>    Directory to serve (default: repository root)",
    "  --help, -h      Show this help",
  ].join("\n");
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return resolve(entry) === resolve(selfPath);
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }
  let handle: ObserverServerHandle;
  try {
    handle = await startObserverServer({
      host: parsed.host,
      port: parsed.port,
      root: parsed.root,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Failed to start observer server: ${message}`);
    process.exitCode = 1;
    return;
  }
  const pageUrl = `${handle.url}/clients/observer/index.html`;
  console.log(`Observer server listening on ${handle.url}`);
  console.log(`  open:  ${pageUrl}?trace=/examples/traces/evolution-demo.jsonl`);
  console.log(`  live:  ${pageUrl}?trace=/my-trace.jsonl&follow=1`);
  console.log(`  root:  ${handle.root}`);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (isMainModule()) {
  void main();
}
