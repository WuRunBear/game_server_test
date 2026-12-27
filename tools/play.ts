import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { island } from "../game/island.js";
import { startServer } from "../src/server.js";
import { FileStore } from "../src/storage.js";

// Local demo only. Keep the HTTP page and the WebSocket world independent.
const page = await readFile("client/island.html");
const ui = createServer((req, res) => {
  if (req.method !== "GET" || req.url !== "/") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(page);
});

const directory = process.env.SAVE_DIR ?? "data/worlds";
if (!directory.trim()) throw new Error("SAVE_DIR must not be empty");
const server = await startServer({
  worldId: island.id, scenario: island, store: new FileStore(directory, island.id),
});
try {
  ui.listen(5173, "127.0.0.1");
  await once(ui, "listening");
  console.log("荒岛已启动。打开 http://127.0.0.1:5173/ ，在两个窗口选择不同角色。");
  console.log("按 Ctrl+C 保存世界并退出。");
  await new Promise<void>(resolve => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  ui.close();
  ui.closeAllConnections();
  await server.close();
  console.log("已保存至第 %d 帧。", server.snapshot().tick);
}
