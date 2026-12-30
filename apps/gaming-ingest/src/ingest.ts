import { createChesscomApiClient } from "@mytuums-gaming/providers";
import { emitStructuredEvent } from "@mytuums-gaming/observability";
import { syncChess } from "./chesscom.js";
import { readConfig, type IngestVariables } from "./config.js";
import type { Priority } from "./limiter.js";
import { riotSyncMessageSchema, type RiotSyncMessage } from "./messages.js";
import { inDb, isStopped, reportFailure, startRun, type IngestBindings } from "./run.js";
import { claimDueSyncs, handleSync } from "./sync.js";

/** How long messages wait when the Worker itself is set up wrongly. */
const MISCONFIGURED_SECONDS = 300;

/** `MessageBatch`, as far as it is used. */
export interface SyncBatch {
  readonly queue: string;
  readonly messages: readonly {
    readonly body: RiotSyncMessage;
    ack(): void;
    retry(options: { delaySeconds: number }): void;
  }[];
}

/** The queue's name ends in its priority, in every environment. */
const priorityOf = (queue: string): Priority =>
  queue.endsWith("-interactive") ? "interactive" : "background";

/** One message after the other. Each is done with or sent back on its own. */
export async function runQueue(
  env: IngestVariables,
  bindings: IngestBindings,
  batch: SyncBatch,
): Promise<void> {
  const operation = priorityOf(batch.queue);
  try {
    const config = readConfig(env);
    for (const message of batch.messages) {
      // The row is still due, so the Cron sends it again once this is over. A retry would
      // only use up the message's tries.
      if (isStopped(config)) {
        message.ack();
        continue;
      }
      const run = startRun(config, bindings, operation);
      const body = riotSyncMessageSchema.safeParse(message.body);
      if (!body.success) {
        emitStructuredEvent({
          event: "riot_ingest_failed",
          level: "error",
          service: "gaming-ingest",
          operation,
          outcome: "BAD_MESSAGE",
          requestId: run.requestId,
        });
        message.ack();
        continue;
      }
      const delaySeconds = await handleSync(run, body.data);
      if (delaySeconds === null) message.ack();
      else message.retry({ delaySeconds });
    }
  } catch (error) {
    reportFailure(error, { operation });
    for (const message of batch.messages) message.retry({ delaySeconds: MISCONFIGURED_SECONDS });
  }
}

/** One minute's work: what is due goes to the background queue. */
export async function runCron(env: IngestVariables, bindings: IngestBindings): Promise<void> {
  const started = Date.now();
  const operation = "schedule";
  try {
    const config = readConfig(env);
    if (isStopped(config)) return;
    const run = startRun(config, bindings, "background");
    const messages = await inDb(run, claimDueSyncs);
    // When this fails, the rows are due again after 15 minutes.
    if (messages.length > 0) {
      await bindings.queues.background.sendBatch(messages.map((body) => ({ body })));
    }
    emitStructuredEvent({
      event: "riot_ingest_completed",
      level: "info",
      service: "gaming-ingest",
      operation,
      outcome: "ok",
      count: messages.length,
      requestId: run.requestId,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    reportFailure(error, { operation });
  }
  await runChessCron(env, bindings);
}

/** After Riot, which only queues, and apart from it, so that neither provider stops the other. */
async function runChessCron(env: IngestVariables, bindings: IngestBindings): Promise<void> {
  try {
    const config = readConfig(env);
    if (isStopped(config)) return;
    const client = createChesscomApiClient({ baseUrl: config.CHESSCOM_PUBAPI_BASE_URL });
    await syncChess(startRun(config, bindings, "background"), client);
  } catch (error) {
    reportFailure(error, { operation: "schedule" }, "chess_sync_failed");
  }
}
