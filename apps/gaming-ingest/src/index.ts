import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { runBackfill } from "./backfill.js";
import { isLocal, readConfig, type IngestVariables } from "./config.js";
import type { RateLimitCoordinator } from "./coordinator.js";
import { runDota2Cron } from "./dota2.js";
import { runFaceitCron } from "./faceit.js";
import { runCron, runQueue } from "./ingest.js";
import type { RiotBackfillParams, RiotSyncMessage } from "./messages.js";
import { startRun, type IngestBindings } from "./run.js";
import { runSteamCron } from "./steam-cron.js";

export { RateLimitCoordinator } from "./coordinator.js";

type IngestEnv = IngestVariables & {
  RATE_LIMITS: DurableObjectNamespace<RateLimitCoordinator>;
  INTERACTIVE_QUEUE: Queue<RiotSyncMessage>;
  BACKGROUND_QUEUE: Queue<RiotSyncMessage>;
  RIOT_BACKFILL: Workflow<RiotBackfillParams>;
};

const bindingsOf = (env: IngestEnv): IngestBindings => ({
  limiterOf(name) {
    // workerd on this machine has no jurisdictions and throws.
    const isHosted = !isLocal(env.ENVIRONMENT);
    const objects = isHosted ? env.RATE_LIMITS.jurisdiction("eu") : env.RATE_LIMITS;
    return objects.getByName(name);
  },
  queues: { interactive: env.INTERACTIVE_QUEUE, background: env.BACKGROUND_QUEUE },
  backfills: env.RIOT_BACKFILL,
});

/** Reads the older matches of one game, after its first sync or after a long pause. */
export class RiotBackfill extends WorkflowEntrypoint<IngestEnv, RiotBackfillParams> {
  run(event: Readonly<WorkflowEvent<RiotBackfillParams>>, step: WorkflowStep) {
    const newRun = () => startRun(readConfig(this.env), bindingsOf(this.env), "background");
    return runBackfill(newRun, event.payload, step);
  }
}

/** This Worker has no public HTTP surface. */
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
  async scheduled(_controller, env) {
    // Riot first: it only queues what is due, while Steam's syncs can take minutes. FACEIT
    // ends within a minute and a half, and beside Steam neither waits for the other. None of them throws.
    await runCron(env, bindingsOf(env));
    await Promise.all([runFaceitCron(env), runDota2Cron(env), runSteamCron(env)]);
  },
  queue(batch, env) {
    return runQueue(env, bindingsOf(env), batch);
  },
} satisfies ExportedHandler<IngestEnv, RiotSyncMessage>;
