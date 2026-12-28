import { startRanger } from "../client/ranger.js";

const { WORLD_URL = "ws://127.0.0.1:3000", WORLD_ID = "outpost", RANGER_KEY = "", RANGER_URL = "",
  RANGER_MODEL = "" } = process.env;

try {
  const stop = startRanger({
    server: WORLD_URL, worldId: WORLD_ID, key: RANGER_KEY, url: RANGER_URL, model: RANGER_MODEL,
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start ranger");
  process.exitCode = 1;
}
