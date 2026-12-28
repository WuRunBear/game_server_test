import { outpost } from "../game/outpost.js";
import { startAdvisor, type AdvisorOptions } from "./advisor.js";
import { startServer } from "./server.js";

type Options = Omit<Parameters<typeof startServer>[0], "scenario">;

/** Bind a controller to one world's ranger, outside the simulation and the player gateway. */
export async function startOutpost(options: Options, advisor?: AdvisorOptions) {
  if (!advisor) return startServer({ ...options, scenario: outpost });

  let instance: ReturnType<typeof outpost.create> | undefined;
  let ready = false;
  const stop = startAdvisor({
    observe: () => ready ? instance?.observe() : undefined,
    submit: (day, answer) => ready && !!instance?.submit(day, answer),
  }, advisor);
  try {
    const server = await startServer({
      ...options,
      scenario: { ...outpost, create(context) { return instance = outpost.create(context); } },
    });
    ready = true; // Do not ask about days simulated during offline catch-up.
    return {
      ...server,
      close() {
        ready = false;
        stop();
        return server.close();
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}
