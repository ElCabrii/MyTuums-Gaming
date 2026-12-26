import type { StatsEnv } from "./env.js";
import { createHandler } from "./handler.js";

let handle: ReturnType<typeof createHandler> | undefined;

export default {
  fetch(request, env, ctx) {
    // One handler per isolate, so the Access signing keys are fetched once.
    handle ??= createHandler(env);
    return handle(request, ctx);
  },
} satisfies ExportedHandler<StatsEnv>;
