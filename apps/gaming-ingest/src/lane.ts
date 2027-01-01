import { newId, schema, type Database, type Transaction } from "@mytuums-gaming/db";
import type { ProviderError } from "@mytuums-gaming/providers";
import { and, asc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { QUEUED_LEASE } from "./messages.js";

// One run of the Cron at a time reads one scope, one request after the other. FACEIT and Dota 2 both
// go this way: their limits stay far away without counting, so neither needs a queue or a limiter.

const { accountSync, platformAccount } = schema;

/** Longer than the budget of a run and what its last account can still take. */
const LEASE_END = sql`now() + interval '3 minutes'`;
const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;
/** When the provider does not say how long to wait, and whenever it refuses our key. */
const PAUSE_SECONDS = 5 * 60;
const MAX_PAUSE_SECONDS = 60 * 60;

export type SyncUpdate = PgUpdateSetSource<typeof accountSync>;
/** Up to a tenth later, so accounts linked together drift apart. */
export const inAbout = (delayMs: number) =>
  new Date(Date.now() + delayMs * (1 + Math.random() / 10));

/** How long nobody may ask the provider anything, or 0 when an answer was only about one account. */
export function pauseSecondsOf(error: Pick<ProviderError, "status" | "retryAfterSeconds">): number {
  const { status, retryAfterSeconds } = error;
  if (status === 401 || status === 403) return PAUSE_SECONDS;
  if (status !== 429 && status !== 503) return 0;
  return Math.min(retryAfterSeconds || PAUSE_SECONDS, MAX_PAUSE_SECONDS);
}

export type Claim = Awaited<ReturnType<ReturnType<typeof createLane>["claim"]>>[number];

/** `isOn` is what an account needs besides not being paused. */
export function createLane(scope: "faceit" | "dota2", limit: number, isOn: SQL) {
  const isScope = eq(accountSync.scope, scope);

  /** Nothing while any row has a live lease: another run still reads, or we were asked to wait. */
  function claim(db: Database) {
    const leaseId = newId();
    return db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ is_mine: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`${scope}-lane`}, 0)) as is_mine`,
      );
      if (!rows[0]?.is_mine) return [];
      const reading = await tx.$count(
        accountSync,
        and(isScope, gt(accountSync.leaseUntil, sql`now()`)),
      );
      if (reading > 0) return [];
      const due = await tx
        .select({
          accountId: platformAccount.id,
          playerId: platformAccount.providerAccountId,
          rev: platformAccount.rev,
          failures: accountSync.failures,
          sourceState: accountSync.sourceState,
          priorityTier: accountSync.priorityTier,
          cursor: accountSync.cursor,
        })
        .from(accountSync)
        .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
        .where(
          and(
            isScope,
            lte(accountSync.nextSyncAt, sql`now()`),
            or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`)),
            eq(platformAccount.paused, false),
            isOn,
          ),
        )
        .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
        .limit(limit)
        .for("update", { of: accountSync, skipLocked: true });
      if (due.length === 0) return [];
      const accountIds = due.map(({ accountId }) => accountId);
      await tx
        .update(accountSync)
        .set({ leaseId, leaseUntil: LEASE_END })
        .where(and(isScope, inArray(accountSync.platformAccountId, accountIds)));
      return due.map((row) => ({ ...row, leaseId }));
    });
  }

  /**
   * Ends the lease with what `work` returns. Does nothing when the account was unlinked, or its lease
   * taken over, while the provider was asked; drops the answer when it was paused or linked again.
   */
  async function finish(
    tx: Transaction,
    { accountId, leaseId, rev }: Pick<Claim, "accountId" | "leaseId" | "rev">,
    work: () => Promise<SyncUpdate> | SyncUpdate,
  ): Promise<void> {
    const row = and(
      isScope,
      eq(accountSync.platformAccountId, accountId),
      eq(accountSync.leaseId, leaseId),
    );
    // The account before its sync row: the order in which an unlink locks them.
    const [account] = await tx
      .select({
        isCurrent: sql<boolean>`not ${platformAccount.paused} and ${isOn}`,
        rev: platformAccount.rev,
      })
      .from(platformAccount)
      .where(eq(platformAccount.id, accountId))
      .for("no key update");
    if (!account || (await tx.$count(accountSync, row)) === 0) return;
    const update = account.isCurrent && account.rev === rev ? await work() : {};
    await tx
      .update(accountSync)
      .set({ leaseId: null, leaseUntil: null, ...update })
      .where(row);
  }

  /**
   * Keeps every run away with a lease, which any row can hold: this account may be gone by now.
   * shortcut: unlinking the account that holds it ends the pause; keep it in a row of its own if a
   * provider ever minds the one request that then comes too early.
   */
  async function pause(tx: Transaction, accountId: string, seconds: number): Promise<void> {
    const holder = tx
      .select({ id: accountSync.platformAccountId })
      .from(accountSync)
      .where(isScope)
      .orderBy(sql`${accountSync.platformAccountId} = ${accountId} desc`)
      .limit(1);
    await tx
      .update(accountSync)
      // Shown as waiting, not as being read.
      .set({
        leaseId: QUEUED_LEASE,
        leaseUntil: sql`now() + make_interval(secs => ${seconds}::int)`,
      })
      .where(and(isScope, eq(accountSync.platformAccountId, holder)));
  }

  /** `keep` stores what was read before the failure. */
  function storeFailure(
    db: Database,
    claimed: Pick<Claim, "accountId" | "leaseId" | "rev" | "failures">,
    code: string,
    pauseSeconds: number,
    keep: (tx: Transaction) => Promise<SyncUpdate> | SyncUpdate = () => ({}),
  ): Promise<void> {
    const failures = claimed.failures + 1;
    const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
    const nextSyncAt = inAbout(Math.max(backoffMs, pauseSeconds * 1000));
    return db.transaction(async (tx) => {
      await finish(tx, claimed, async () => ({
        ...(await keep(tx)),
        failures,
        lastErrorCode: code,
        nextSyncAt,
      }));
      if (pauseSeconds > 0) await pause(tx, claimed.accountId, pauseSeconds);
    });
  }

  /** Those that were not begun. */
  const release = (db: Database, leaseId: string) =>
    db
      .update(accountSync)
      .set({ leaseId: null, leaseUntil: null })
      .where(and(isScope, eq(accountSync.leaseId, leaseId)));

  return { claim, finish, storeFailure, release };
}
