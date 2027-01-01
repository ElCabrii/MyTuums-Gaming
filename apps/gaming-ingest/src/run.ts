import {
  EnvironmentMismatchError,
  withGamingDb,
  type Database,
  type schema,
} from "@mytuums-gaming/db";
import { emitStructuredEvent, reportBackendFailure } from "@mytuums-gaming/observability";
import {
  createRiotApiClient,
  ProviderError,
  type RiotAnswer,
  type RiotApiClient,
  type RiotGameName,
  type RiotPlatform,
} from "@mytuums-gaming/providers";
import type { IngestConfig } from "./config.js";
import type { Lease, LeaseRequest, LimitReport, Priority } from "./limiter.js";
import type { RiotBackfillParams, RiotSyncMessage } from "./messages.js";

/** How long one run waits for Riot's limits before it goes back to its queue. */
const PATIENCE_MS = 60_000;
/** For the statements of one connection together. */
const DATABASE_MS = 15_000;

/** A queue holds a message back for a day at most. */
const MAX_DELAY_SECONDS = 86_400;

/** What this Worker is bound to, as far as it is used, so that a test can stand in for it. */
export interface IngestBindings {
  limiterOf(name: LimiterName): {
    acquire(request: LeaseRequest): Promise<Lease> | Lease;
    report(report: LimitReport): Promise<void> | void;
  };
  queues: Record<
    Priority,
    { sendBatch(messages: { body: RiotSyncMessage }[]): Promise<object | void> }
  >;
  backfills: {
    createBatch(batch: {
      instances: { id: string; params: RiotBackfillParams }[];
    }): Promise<{ errors: { code: number }[] }>;
  };
}

type RiotHost = RiotPlatform | Parameters<RiotApiClient["getLolMatch"]>[0];
/**
 * Riot counts for each key and host. `shared` is one key that both games use: two counts of it would
 * together grant twice what it may do. The name is seen in Cloudflare, so it never holds the key.
 */
type KeySlot = RiotGameName | "shared";
export type LimiterName = `${KeySlot}:${RiotHost}`;

/** One message, one step of a backfill or one minute of the Cron. */
export interface Run {
  config: IngestConfig;
  bindings: IngestBindings;
  /** For each game, the client that sends its key, and where the calls of that key are counted. */
  riot: Record<RiotGameName, { client: RiotApiClient; keySlot: KeySlot }>;
  priority: Priority;
  requestId: string;
  patientUntil: number;
}

export function startRun(config: IngestConfig, bindings: IngestBindings, priority: Priority): Run {
  const { RIOT_LOL_API_KEY: lolKey, RIOT_TFT_API_KEY: tftKey, RIOT_API_BASE_URL: baseUrl } = config;
  // By the keys themselves, so that the same one stored twice is still counted once.
  const isShared = lolKey === tftKey;
  const riotFor = (game: RiotGameName, apiKey: string) => ({
    client: createRiotApiClient({ apiKey, baseUrl }),
    keySlot: isShared ? ("shared" as const) : game,
  });
  return {
    config,
    bindings,
    riot: { lol: riotFor("lol", lolKey), tft: riotFor("tft", tftKey) },
    priority,
    requestId: crypto.randomUUID(),
    patientUntil: Date.now() + PATIENCE_MS,
  };
}

/** Frozen writes and paused providers both stop everything here: each reading ends in a write. */
export const isStopped = ({ MAINTENANCE_MODE, INGEST_MODE }: IngestConfig) =>
  MAINTENANCE_MODE === "writes-blocked" || INGEST_MODE === "paused";

/** One connection for one piece of work. Never ask Riot inside `work`. */
export function inDb<T>(
  { config }: Pick<Run, "config">,
  work: (db: Database) => Promise<T>,
): Promise<T> {
  const deadline = new Date(Date.now() + DATABASE_MS).toISOString();
  return withGamingDb({ config, call: { deadline }, service: "gaming-ingest" }, work);
}

/** Riot's limits leave no room for as long as this run may wait. Not a failure: try again later. */
export class RiotLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterMs: number) {
    super("Riot's rate limits leave no room now.");
    this.name = "RiotLimited";
    this.retryAfterSeconds = Math.min(Math.ceil(retryAfterMs / 1000), MAX_DELAY_SECONDS);
  }
}

/** The client's own names for its requests: what the limits are counted by, and what is logged. */
export type RiotMethod =
  "account" | "active_region" | `${"lol" | "tft"}_${"league" | "match_ids" | "match"}`;

/**
 * Asks Riot one thing with the key of `game`, once the limits of that key on `host` allow it, and
 * reports what the answer says of them.
 * A 429 is tried again when it may be. Any other failure leaves as the client's `ProviderError`.
 */
export async function askRiot<T>(
  run: Run,
  game: RiotGameName,
  host: RiotHost,
  method: RiotMethod,
  call: (riot: RiotApiClient) => Promise<RiotAnswer<T>>,
): Promise<T> {
  const { client, keySlot } = run.riot[game];
  const limiter = run.bindings.limiterOf(`${keySlot}:${host}`);
  while (true) {
    const lease = await limiter.acquire({ method, priority: run.priority });
    if (!lease.granted) {
      const { retryAfterMs } = lease;
      if (Date.now() + retryAfterMs > run.patientUntil) throw new RiotLimited(retryAfterMs);
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
      continue;
    }
    let answer: RiotAnswer<T>;
    try {
      answer = await call(client);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      const { appRateLimit, appRateLimitCount, methodRateLimit, methodRateLimitCount } = error;
      const { rateLimitType: type, retryAfterSeconds } = error;
      await limiter.report({
        method,
        appRateLimit,
        appRateLimitCount,
        methodRateLimit,
        methodRateLimitCount,
        refused: type && { type, retryAfterSeconds },
      });
      if (type === undefined) throw error;
      emitStructuredEvent({
        event: "riot_rate_limited",
        level: "warn",
        service: "gaming-ingest",
        provider: "riot",
        operation: method,
        outcome: type,
        status: error.status,
        requestId: run.requestId,
      });
      continue;
    }
    await limiter.report({ method, ...answer.rateLimits });
    return answer.data;
  }
}

/** Logs why something failed, without what it was about. */
export function reportFailure(
  cause: unknown,
  {
    event: name = "riot_ingest_failed",
    requestId,
    scope,
    operation,
  }: {
    event?: "riot_ingest_failed" | "faceit_sync_failed" | "dota2_sync_failed";
    requestId?: string;
    scope?: RiotSyncMessage["scope"] | typeof schema.FACEIT_SCOPE | typeof schema.DOTA2_SCOPE;
    operation: string;
  },
): void {
  const event = { service: "gaming-ingest", requestId, scope } as const;
  if (cause instanceof EnvironmentMismatchError) {
    const { check } = cause;
    emitStructuredEvent({ ...event, event: "environment_mismatch", level: "error", check });
  } else if (cause instanceof ProviderError) {
    emitStructuredEvent({
      ...event,
      event: name,
      level: "warn",
      provider: cause.provider,
      operation: cause.operation,
      outcome: cause.code,
      status: cause.status,
    });
  } else {
    reportBackendFailure({ ...event, event: name, operation }, cause);
  }
}
