import { island } from "../game/island.js";
import { wilds } from "../game/wilds.js";
import type { AdvisorOptions } from "./advisor.js";
import { startOutpost } from "./outpost-server.js";
import { startServer } from "./server.js";
import { FileStore } from "./storage.js";

async function main(): Promise<void> {
  const game = process.argv[2] ?? process.env.GAME ?? "empty";
  const scenario = [island, wilds].find(s => s.id === game);
  if (game !== "empty" && game !== "outpost" && !scenario) throw new Error("GAME must be empty, island, wilds or outpost");
  const { RANGER_URL, RANGER_MODEL } = process.env;
  if (game === "outpost" && !!RANGER_URL !== !!RANGER_MODEL) {
    throw new Error("Set both RANGER_URL and RANGER_MODEL to enable model decisions");
  }
  const { WORLD_ID = game === "empty" ? "main" : game, SAVE_DIR = "data/worlds", HOST = "127.0.0.1", PORT = "3000" } = process.env;
  if (!/^[0-9]+$/.test(PORT) || Number(PORT) > 65535) throw new Error("Invalid PORT");
  if (!HOST.trim() || !SAVE_DIR.trim()) throw new Error("HOST and SAVE_DIR must not be empty");

  const options = { worldId: WORLD_ID, store: new FileStore(SAVE_DIR, WORLD_ID), host: HOST, port: Number(PORT) };
  const advisor: AdvisorOptions | undefined = RANGER_URL && RANGER_MODEL ? {
    url: RANGER_URL, model: RANGER_MODEL,
    onDecision: (day, result) => console.log("Ranger day %d model response: %s", day, result),
  } : undefined;
  const server = game === "outpost"
    ? await startOutpost(options, advisor)
    : await startServer({ ...options, ...(scenario && { scenario }) });
  if (game === "outpost") console.log("Ranger decisions: %s", advisor ? "local model with fallback" : "local rules");
  const host = HOST.includes(":") ? "[" + HOST + "]" : HOST;
  console.log("World %s ready at ws://%s:%d (tick %d)", WORLD_ID, host, server.port, server.snapshot().tick);

  const stop = () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    server.close().then(
      () => console.log("World %s saved at tick %d", WORLD_ID, server.snapshot().tick),
      (error: unknown) => {
        console.error("Shutdown failed", error);
        process.exitCode = 1;
      },
    );
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error("Could not start world", error);
  process.exitCode = 1;
});
