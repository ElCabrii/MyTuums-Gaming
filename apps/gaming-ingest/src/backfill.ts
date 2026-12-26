import { schema, type Database } from "@mytuums-gaming/db";
import { emitStructuredEvent } from "@mytuums-gaming/observability";
import { and, eq } from "drizzle-orm";
import { isRiotPlatform, listNewMatches, readMatches, type GameTarget } from "./matches.js";
import { riotBackfillParamsSchema, type RiotBackfillParams } from "./messages.js";
import { inDb, isStopped, reportFailure, RiotLimited, type Run } from "./run.js";
import { findNewMatchIds, isIngestible } from "./store.js";
import { raiseRev, readUntilOf } from "./sync.js";

const { accountSync, platformAccount } = schema;

const MATCHES_PER_STEP = 10;
/** Riot's longest usual window is ten minutes, so this many waits are hours without any room. */
const WAITS_PER_STEP = 50;
const STEP_CONFIG = {
  retries: { limit: 3, delay: "30 seconds", backoff: "exponential" },
  timeout: "5 minutes",
} as const;

/** What a step leaves in the state of the Workflow: match IDs and numbers, never who played. */
type StepResult<T> = ({ status: "done" } & T) | { status: "stopped" } | Limited;
interface Limited {
  status: "limited";
  retryAfterSeconds: number;
}

/** `WorkflowStep`, as far as it is used. */
export interface BackfillStep {
  do<T extends { status: string }>(
    name: string,
    config: typeof STEP_CONFIG,
    work: () => Promise<T>,
  ): Promise<T>;
  sleep(name: string, durationMs: number): Promise<void>;
}

/** Read again by every step, so an unlink, a pause or an opt-out ends the backfill at once. */
async function findTarget(
  db: Database,
  { platformAccountId, game }: RiotBackfillParams,
): Promise<GameTarget | null> {
  const [row] = await db
    .select({
      accountId: platformAccount.id,
      idNamespace: platformAccount.idNamespace,
      puuid: platformAccount.providerAccountId,
      platform: accountSync.platformRouting,
      cursor: accountSync.cursor,
    })
    .from(accountSync)
    .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
    .where(
      and(eq(platformAccount.id, platformAccountId), eq(accountSync.scope, game), isIngestible),
    );
  if (!row || !isRiotPlatform(row.platform)) return null;
  const { platform, cursor, ...account } = row;
  return { ...account, game, platform, readUntil: readUntilOf(cursor) };
}

/** Says that everything before `readUntil` was read, so the next sync starts there. */
function recordRead(db: Database, { accountId, game }: GameTarget, readUntil: Date): Promise<void> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: platformAccount.id })
      .from(platformAccount)
      .where(eq(platformAccount.id, accountId))
      .for("no key update");
    const row = and(eq(accountSync.platformAccountId, accountId), eq(accountSync.scope, game));
    const [sync] = await tx.select({ cursor: accountSync.cursor }).from(accountSync).where(row);
    const known = sync && readUntilOf(sync.cursor);
    // A sync that ran in the meantime can have read further.
    if (!known || known < readUntil) {
      await tx
        .update(accountSync)
        .set({ cursor: { readUntil: readUntil.toISOString() } })
        .where(row);
    }
    await raiseRev(tx, accountId);
  });
}

/**
 * Reads up to 100 matches of one game that a sync left, newest first, in steps that each keep what
 * they stored. `newRun` is called for each step, and reads the Worker's modes again.
 */
export async function runBackfill(
  newRun: () => Run,
  payload: RiotBackfillParams,
  step: BackfillStep,
): Promise<{ status: "done" | "stopped" }> {
  const params = riotBackfillParamsSchema.parse(payload);

  async function attempt<T extends { count: number }>(
    operation: string,
    work: (run: Run, target: GameTarget) => Promise<T | null>,
  ): Promise<StepResult<T>> {
    const started = Date.now();
    const run = newRun();
    const { requestId } = run;
    const event = {
      event: "riot_backfill_step",
      level: "info",
      service: "gaming-ingest",
      requestId,
      scope: params.game,
      operation,
    } as const;
    try {
      const target = isStopped(run.config) ? null : await inDb(run, (db) => findTarget(db, params));
      const result = target && (await work(run, target));
      const durationMs = Date.now() - started;
      if (!result) {
        emitStructuredEvent({ ...event, outcome: "stopped", durationMs });
        return { status: "stopped" };
      }
      emitStructuredEvent({ ...event, outcome: "ok", count: result.count, durationMs });
      return { status: "done", ...result };
    } catch (error) {
      if (error instanceof RiotLimited) {
        emitStructuredEvent({ ...event, outcome: "limited" });
        return { status: "limited", retryAfterSeconds: error.retryAfterSeconds };
      }
      reportFailure(error, { requestId, scope: params.game, operation });
      throw error;
    }
  }

  /** Sleeps between two tries when Riot's limits leave no room, which costs nothing. */
  async function perform<T extends { count: number }>(
    name: string,
    operation: string,
    work: (run: Run, target: GameTarget) => Promise<T | null>,
  ): Promise<({ status: "done" } & T) | null> {
    for (let wait = 1; wait <= WAITS_PER_STEP; wait += 1) {
      const result = await step.do(`${name}, try ${wait}`, STEP_CONFIG, () =>
        attempt(operation, work),
      );
      if (result.status === "done") return result;
      if (result.status === "stopped") return null;
      await step.sleep(`${name}, wait ${wait}`, result.retryAfterSeconds * 1000);
    }
    return null;
  }

  const listed = await perform("list", "list", async (run, target) => {
    const readAt = Date.now();
    const matchIds = await listNewMatches(run, target);
    return { readAt, matchIds, count: matchIds.length };
  });
  if (!listed) return { status: "stopped" };
  const { matchIds, readAt } = listed;

  for (let next = 0; next < matchIds.length; next += MATCHES_PER_STEP) {
    const ids = matchIds.slice(next, next + MATCHES_PER_STEP);
    const read = await perform(`matches from ${next}`, "matches", async (run, target) => {
      // A try before this one, or a sync, may have stored some.
      const missing = await inDb(run, (db) => findNewMatchIds(db, target, ids, new Date(0)));
      const count = await readMatches(run, target, missing);
      return count === null ? null : { count };
    });
    if (!read) return { status: "stopped" };
  }

  const finished = await perform("finish", "finish", async (run, target) => {
    await inDb(run, (db) => recordRead(db, target, new Date(readAt)));
    return { count: matchIds.length };
  });
  return { status: finished ? "done" : "stopped" };
}
