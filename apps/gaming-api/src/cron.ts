import { EnvironmentMismatchError } from "@mytuums-gaming/db";
import { emitStructuredEvent, reportBackendFailure } from "@mytuums-gaming/observability";
import { readConfig, type GamingEnv } from "./config.js";
import { replayOptOuts } from "./opt-out.js";
import { reportMismatch } from "./rpc.js";

/**
 * One minute's work: the opt-outs that were cut off, or that a restored database forgot. It stays
 * here, next to the journal and the key that hashes it; gaming-ingest does the rest. Paused
 * ingestion does not stop it.
 */
export async function runCron(env: GamingEnv): Promise<void> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const event = { service: "gaming-api", requestId } as const;
  try {
    const config = readConfig(env);
    if (config.MAINTENANCE_MODE === "writes-blocked") return;
    await replayOptOuts({ config, bindings: env });
    emitStructuredEvent({
      ...event,
      event: "opt_out_replay_completed",
      level: "info",
      durationMs: Date.now() - started,
    });
  } catch (error) {
    if (error instanceof EnvironmentMismatchError) reportMismatch(error.check, requestId);
    else reportBackendFailure({ ...event, event: "opt_out_replay_failed" }, error);
  }
}
