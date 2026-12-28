import { outpost } from "../game/outpost.js";
import { startServer } from "./server.js";

type Options = Omit<Parameters<typeof startServer>[0], "scenario" | "control">;

/** Policy belongs to this deployment. Changing it doesn't replace the resident or its memories. */
export async function startOutpost(options: Options, { mode, key }: { mode: string; key?: string | undefined } = { mode: "rules" }) {
  if (mode === "rules") return startServer({ ...options, scenario: outpost });
  if (mode !== "event" && mode !== "daily") throw new Error("RANGER_MODE must be rules, event or daily");
  if (!key || !/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw new Error("Invalid or missing RANGER_KEY");

  let instance: ReturnType<typeof outpost.create>;
  return startServer({
    ...options,
    scenario: { ...outpost, create(context) { return instance = outpost.create(context); } },
    control: {
      actor: "ranger-1", key,
      observe: () => instance.observe(mode === "event"),
      submit: (day, answer) => instance.submit(day, answer),
    },
  });
}
