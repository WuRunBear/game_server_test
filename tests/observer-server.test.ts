import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  createObserverServer,
  parseCliArgs,
  startObserverServer,
  type ObserverServerHandle,
} from "../scripts/observer-server.js";

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

const tempDirs: string[] = [];
const handles: ObserverServerHandle[] = [];

function makeTempDir(prefix = "observer-server-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawRequest(
  port: number,
  method: string,
  path: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: { Connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            text: body.toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function startTestServer(root: string): Promise<ObserverServerHandle> {
  const handle = await startObserverServer({ host: "127.0.0.1", port: 0, root });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("observer server static files", () => {
  it("serves files with correct MIME types, supports HEAD and returns 404 for missing files", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, "clients", "observer"), { recursive: true });
    mkdirSync(join(root, "examples", "traces"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<!doctype html><title>observer</title>");
    writeFileSync(join(root, "clients", "observer", "index.html"), "<!doctype html><p>ok</p>");
    writeFileSync(join(root, "clients", "observer", "app.js"), "console.log('ok');");
    writeFileSync(join(root, "clients", "observer", "style.css"), "body { color: white; }");
    writeFileSync(join(root, "examples", "traces", "demo.jsonl"), "{\"type\":\"meta\"}\n");
    writeFileSync(join(root, "data.json"), "{\"ok\":true}");
    writeFileSync(join(root, "notes.txt"), "hello");
    writeFileSync(join(root, "pixel.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");

    const { port } = await startTestServer(root);

    const html = await rawRequest(port, "GET", "/clients/observer/index.html?trace=/examples/traces/demo.jsonl");
    expect(html.status).toBe(200);
    expect(html.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(html.headers["content-length"]).toBe(String(html.body.length));
    expect(html.text).toContain("ok");

    const js = await rawRequest(port, "GET", "/clients/observer/app.js");
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");

    const css = await rawRequest(port, "GET", "/clients/observer/style.css");
    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");

    const jsonl = await rawRequest(port, "GET", "/examples/traces/demo.jsonl");
    expect(jsonl.status).toBe(200);
    expect(jsonl.headers["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(jsonl.text).toBe("{\"type\":\"meta\"}\n");

    const json = await rawRequest(port, "GET", "/data.json");
    expect(json.status).toBe(200);
    expect(json.headers["content-type"]).toBe("application/json; charset=utf-8");

    const txt = await rawRequest(port, "GET", "/notes.txt");
    expect(txt.status).toBe(200);
    expect(txt.headers["content-type"]).toBe("text/plain; charset=utf-8");

    const svg = await rawRequest(port, "GET", "/pixel.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers["content-type"]).toBe("image/svg+xml");

    const head = await rawRequest(port, "HEAD", "/clients/observer/index.html");
    expect(head.status).toBe(200);
    expect(head.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(head.headers["content-length"]).toBe(String(Buffer.byteLength("<!doctype html><p>ok</p>")));
    expect(head.body.length).toBe(0);

    const missing = await rawRequest(port, "GET", "/nope.html");
    expect(missing.status).toBe(404);

    const directory = await rawRequest(port, "GET", "/clients/observer/");
    expect(directory.status).toBe(404);

    const post = await rawRequest(port, "POST", "/clients/observer/index.html");
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe("GET, HEAD");
  });

  it("blocks raw and encoded path traversal and symlinks escaping the root", async () => {
    const parent = makeTempDir();
    const root = join(parent, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "inside.txt"), "INSIDE");
    writeFileSync(join(parent, "outside.txt"), "OUTSIDE_SECRET");
    try {
      // Symlink inside root pointing outside root.
      const { symlinkSync } = await import("node:fs");
      symlinkSync(join(parent, "outside.txt"), join(root, "escape-link.txt"));
    } catch {
      // Symlinks may be unavailable on some platforms; traversal checks still run.
    }

    const { port } = await startTestServer(root);

    for (const path of [
      "/../outside.txt",
      "/%2e%2e/outside.txt",
      "/%2e%2e%2foutside.txt",
      "/sub/../../outside.txt",
      "/..%5coutside.txt",
    ]) {
      const res = await rawRequest(port, "GET", path);
      expect(res.status, path).toBe(403);
      expect(res.text).not.toContain("OUTSIDE_SECRET");
    }

    const symlink = await rawRequest(port, "GET", "/escape-link.txt");
    expect([403, 404]).toContain(symlink.status);
    expect(symlink.text).not.toContain("OUTSIDE_SECRET");

    const inside = await rawRequest(port, "GET", "/inside.txt");
    expect(inside.status).toBe(200);
    expect(inside.text).toBe("INSIDE");
  });
});

describe("observer server /api/trace", () => {
  it("returns snapshots, incremental appends, EOF, truncation resets and errors", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, "traces"), { recursive: true });
    const tracePath = join(root, "traces", "live.jsonl");
    const first = "{\"type\":\"meta\",\"version\":1}\n{\"type\":\"sample\",\"sampleIndex\":0}\n";
    writeFileSync(tracePath, first);

    const { port } = await startTestServer(root);

    const initial = await rawRequest(port, "GET", "/api/trace?path=/traces/live.jsonl&offset=0");
    expect(initial.status).toBe(200);
    expect(initial.headers["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(initial.headers["cache-control"]).toBe("no-store");
    expect(initial.headers["x-start-offset"]).toBe("0");
    expect(initial.headers["x-end-offset"]).toBe(String(Buffer.byteLength(first)));
    expect(initial.headers["x-file-size"]).toBe(String(Buffer.byteLength(first)));
    expect(initial.headers["x-reset"]).toBeUndefined();
    expect(initial.text).toBe(first);

    // Default offset is 0.
    const defaultOffset = await rawRequest(port, "GET", "/api/trace?path=traces/live.jsonl");
    expect(defaultOffset.status).toBe(200);
    expect(defaultOffset.text).toBe(first);

    const secondChunk = "{\"type\":\"sample\",\"sampleIndex\":1,\"note\":\"岛屿\"}\n";
    appendFileSync(tracePath, secondChunk);
    const second = await rawRequest(
      port,
      "GET",
      `/api/trace?path=/traces/live.jsonl&offset=${initial.headers["x-end-offset"]}`,
    );
    expect(second.status).toBe(200);
    expect(second.headers["x-start-offset"]).toBe(String(Buffer.byteLength(first)));
    expect(second.headers["x-end-offset"]).toBe(String(Buffer.byteLength(first + secondChunk)));
    expect(second.headers["x-file-size"]).toBe(String(Buffer.byteLength(first + secondChunk)));
    expect(second.headers["x-reset"]).toBeUndefined();
    expect(second.body.toString("utf8")).toBe(secondChunk);

    // Offset at EOF returns an empty 200 body with current headers.
    const eof = await rawRequest(
      port,
      "GET",
      `/api/trace?path=/traces/live.jsonl&offset=${second.headers["x-end-offset"]}`,
    );
    expect(eof.status).toBe(200);
    expect(eof.body.length).toBe(0);
    expect(eof.headers["x-start-offset"]).toBe(second.headers["x-end-offset"]);
    expect(eof.headers["x-end-offset"]).toBe(second.headers["x-end-offset"]);
    expect(eof.headers["x-file-size"]).toBe(second.headers["x-end-offset"]);
    expect(eof.headers["x-reset"]).toBeUndefined();

    // HEAD returns headers without a body.
    const head = await rawRequest(port, "HEAD", "/api/trace?path=/traces/live.jsonl&offset=0");
    expect(head.status).toBe(200);
    expect(head.headers["x-file-size"]).toBe(second.headers["x-end-offset"]);
    expect(head.body.length).toBe(0);

    // Truncated/restarted file: request beyond EOF returns reset header and full new content.
    const truncated = "{\"type\":\"meta\",\"version\":1}\n";
    writeFileSync(tracePath, truncated);
    const reset = await rawRequest(
      port,
      "GET",
      `/api/trace?path=/traces/live.jsonl&offset=${second.headers["x-end-offset"]}`,
    );
    expect(reset.status).toBe(200);
    expect(reset.headers["x-reset"]).toBe("1");
    expect(reset.headers["x-start-offset"]).toBe("0");
    expect(reset.headers["x-end-offset"]).toBe(String(Buffer.byteLength(truncated)));
    expect(reset.headers["x-file-size"]).toBe(String(Buffer.byteLength(truncated)));
    expect(reset.text).toBe(truncated);

    // Missing file -> 404 JSON error.
    const missing = await rawRequest(port, "GET", "/api/trace?path=/traces/missing.jsonl&offset=0");
    expect(missing.status).toBe(404);
    expect(missing.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(missing.text).error).toContain("not found");

    // Traversal and encoded traversal blocked.
    for (const path of [
      "/api/trace?path=../outside.txt&offset=0",
      "/api/trace?path=%2e%2e%2foutside.txt&offset=0",
      "/api/trace?path=%252e%252e%252foutside.txt&offset=0",
      "/api/trace?path=/../outside.txt&offset=0",
    ]) {
      const res = await rawRequest(port, "GET", path);
      expect(res.status, path).toBe(403);
    }

    // Bad/missing path and offset errors.
    for (const path of [
      "/api/trace?offset=0",
      "/api/trace?path=&offset=0",
      "/api/trace?path=/traces/live.jsonl&offset=-1",
      "/api/trace?path=/traces/live.jsonl&offset=abc",
      "/api/trace?path=/traces/live.jsonl&offset=1.5",
      "/api/trace?path=/traces/live.jsonl&offset=",
    ]) {
      const res = await rawRequest(port, "GET", path);
      expect(res.status, path).toBe(400);
      expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(typeof JSON.parse(res.text).error).toBe("string");
    }
  });

  it("starts on an ephemeral port, exposes url/close and closes idempotently", async () => {
    const root = makeTempDir();
    writeFileSync(join(root, "index.html"), "hello");
    const handle = await startTestServer(root);
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
    expect(handle.server.listening).toBe(true);
    expect(handle.root).toBe(root);

    const res = await rawRequest(handle.port, "GET", "/index.html");
    expect(res.status).toBe(200);

    await handle.close();
    await handle.close();
    expect(handle.server.listening).toBe(false);
    await expect(rawRequest(handle.port, "GET", "/index.html")).rejects.toThrow();
  });
});

describe("observer server history API", () => {
  it("returns a town history index and rejects missing, unsafe and invalid history paths", async () => {
    const root = makeTempDir();
    const historyDir = join(root, "data", "town-history", "demo");
    mkdirSync(historyDir, { recursive: true });
    const index = {
      type: "history-index",
      version: 1,
      worldId: "demo",
      gameId: "town",
      updatedAt: 123,
      days: [
        { day: 1, dir: "day-0001", startTick: 1, endTick: 2400, closed: true, samples: 20, events: 7 },
        { day: 2, dir: "day-0002", startTick: 2401, endTick: null, closed: false, samples: 3, events: 2 },
      ],
    };
    writeFileSync(join(historyDir, "index.json"), JSON.stringify(index));
    const badDir = join(root, "data", "town-history", "bad");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "index.json"), "{broken");
    const noDaysDir = join(root, "data", "town-history", "nodays");
    mkdirSync(noDaysDir, { recursive: true });
    writeFileSync(join(noDaysDir, "index.json"), JSON.stringify({ type: "history-index" }));
    writeFileSync(join(root, "secret.json"), "{}");

    const { port } = await startTestServer(root);

    const ok = await rawRequest(port, "GET", "/api/history?path=/data/town-history/demo");
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(ok.text)).toEqual(index);

    const relative = await rawRequest(port, "GET", "/api/history?path=data/town-history/demo");
    expect(relative.status).toBe(200);
    expect(JSON.parse(relative.text)).toEqual(index);

    const head = await rawRequest(port, "HEAD", "/api/history?path=/data/town-history/demo");
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(index))));

    const missingParam = await rawRequest(port, "GET", "/api/history");
    expect(missingParam.status).toBe(400);
    expect(JSON.parse(missingParam.text).error).toMatch(/Missing path/);

    const missingDir = await rawRequest(port, "GET", "/api/history?path=/data/town-history/nope");
    expect(missingDir.status).toBe(404);
    expect(JSON.parse(missingDir.text).error).toMatch(/not found/i);

    const fileNotDir = await rawRequest(port, "GET", "/api/history?path=/secret.json");
    expect(fileNotDir.status).toBe(404);

    const traversal = await rawRequest(port, "GET", "/api/history?path=..%2Fsecret.json");
    expect(traversal.status).toBe(403);
    expect(JSON.parse(traversal.text).error).toMatch(/escapes/);

    const absoluteTraversal = await rawRequest(port, "GET", "/api/history?path=/data/../../secret.json");
    expect(absoluteTraversal.status).toBe(403);

    const broken = await rawRequest(port, "GET", "/api/history?path=/data/town-history/bad");
    expect(broken.status).toBe(422);
    expect(JSON.parse(broken.text).error).toMatch(/Invalid history index JSON/);

    const noDays = await rawRequest(port, "GET", "/api/history?path=/data/town-history/nodays");
    expect(noDays.status).toBe(422);
    expect(JSON.parse(noDays.text).error).toMatch(/days array/);
  });
});

describe("observer server factory and CLI args", () => {
  it("validates createObserverServer options", () => {
    const root = makeTempDir();
    expect(() => createObserverServer({ root, port: -1 })).toThrow(/port/);
    expect(() => createObserverServer({ root, port: 65536 })).toThrow(/port/);
    expect(() => createObserverServer({ root, port: 1.5 })).toThrow(/port/);
    expect(() => createObserverServer({ root, host: "" })).toThrow(/host/);
    expect(() => createObserverServer({ root, host: "bad host" })).toThrow(/Invalid host/);
    expect(() => createObserverServer({ root: join(root, "missing") })).toThrow(/does not exist/);
    const created = createObserverServer({ root, port: 0 });
    expect(created.server.listening).toBe(false);
    created.server.close();
  });

  it("parses CLI flags and rejects invalid values", () => {
    const root = makeTempDir();
    const parsed = parseCliArgs(["--port", "6000", "--host", "127.0.0.1", "--root", root]);
    expect(typeof parsed).not.toBe("string");
    if (typeof parsed !== "string") {
      expect(parsed.port).toBe(6000);
      expect(parsed.host).toBe("127.0.0.1");
      expect(parsed.root).toBe(root);
      expect(parsed.help).toBe(false);
    }
    const inline = parseCliArgs(["--port=0", `--root=${root}`]);
    expect(typeof inline).not.toBe("string");
    if (typeof inline !== "string") expect(inline.port).toBe(0);

    expect(parseCliArgs(["--port"])).toContain("Invalid --port");
    expect(parseCliArgs(["--port", "abc"])).toContain("Invalid --port");
    expect(parseCliArgs(["--port", "70000"])).toContain("Invalid --port");
    expect(parseCliArgs(["--host", "bad host"])).toContain("host");
    expect(parseCliArgs(["--root", join(root, "missing")])).toContain("Invalid --root");
    expect(parseCliArgs(["--bogus"])).toContain("Unknown argument");
    const help = parseCliArgs(["--help"]);
    expect(typeof help).not.toBe("string");
    if (typeof help !== "string") expect(help.help).toBe(true);
  });
});
