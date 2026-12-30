import { newId, schema, type Database, type Transaction } from "@mytuums-gaming/db";
import { emitStructuredEvent, safeErrorDetails } from "@mytuums-gaming/observability";
import {
  ProviderError,
  type ChesscomApiClient,
  type ChesscomPlayer,
  type ChesscomStats,
} from "@mytuums-gaming/providers";
import { and, asc, eq, gt, inArray, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import * as z from "zod";
import { QUEUED_LEASE } from "./messages.js";
import { inDb, reportFailure, type Run } from "./run.js";

// Chess.com allows serial access only. So one run of the Cron at a time reads it, one request after
// the other, and nothing of it goes through the queues, whose consumers run in parallel.

const { accountSync, chessProfile, chessRating, platformAccount, CHESS_SCOPE } = schema;

const CLAIMS_PER_RUN = 40;
/** No account is begun later than this. Two requests of 8 s then still end within the lease. */
const BUDGET_MS = 40_000;
const LEASE_END = sql`now() + interval '3 minutes'`;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

type SyncUpdate = PgUpdateSetSource<typeof accountSync>;
const cursorSchema = z
  .object({ player: z.string().nullable(), stats: z.string().nullable() })
  .catch({ player: null, stats: null });
const inAbout = (delayMs: number) => new Date(Date.now() + delayMs * (1 + Math.random() / 10));

/**
 * Nothing while any row has a live lease: another run still reads, or Chess.com asked us to wait.
 * That is what keeps the requests serial.
 * shortcut: unlinking the very account that is being read removes its lease, so two requests can
 * then overlap once. A lock of its own would end that, if Chess.com ever minds.
 */
export function claimChess(db: Database) {
  const leaseId = newId();
  return db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ is_mine: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended('chesscom-lane', 0)) as is_mine`,
    );
    if (!rows[0]?.is_mine) return [];
    const isChess = eq(accountSync.scope, CHESS_SCOPE);
    const [reading] = await tx
      .select({ id: accountSync.platformAccountId })
      .from(accountSync)
      .where(and(isChess, gt(accountSync.leaseUntil, sql`now()`)))
      .limit(1);
    if (reading) return [];
    const due = await tx
      .select({
        accountId: platformAccount.id,
        username: platformAccount.displayName,
        playerId: chessProfile.playerId,
        cursor: accountSync.cursor,
        failures: accountSync.failures,
      })
      .from(accountSync)
      .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
      .leftJoin(chessProfile, eq(chessProfile.platformAccountId, platformAccount.id))
      .where(
        and(
          isChess,
          lte(accountSync.nextSyncAt, sql`now()`),
          or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`)),
          eq(platformAccount.paused, false),
          eq(platformAccount.syncLibrary, true),
        ),
      )
      .orderBy(asc(accountSync.priorityTier), asc(accountSync.nextSyncAt))
      .limit(CLAIMS_PER_RUN)
      .for("update", { of: accountSync, skipLocked: true });
    if (due.length === 0) return [];
    await tx
      .update(accountSync)
      .set({ leaseId, leaseUntil: LEASE_END })
      .where(
        and(
          isChess,
          inArray(
            accountSync.platformAccountId,
            due.map(({ accountId }) => accountId),
          ),
        ),
      );
    return due.map((row) => ({ ...row, cursor: cursorSchema.parse(row.cursor), leaseId }));
  });
}
type Claim = Awaited<ReturnType<typeof claimChess>>[number];

/** Ends the lease, unless `work` sets one. Drops the answer of an account unlinked, paused or renamed since. */
function finish(
  db: Database,
  claim: Claim,
  work: (tx: Transaction) => Promise<SyncUpdate> | SyncUpdate,
): Promise<void> {
  const row = and(
    eq(accountSync.platformAccountId, claim.accountId),
    eq(accountSync.scope, CHESS_SCOPE),
    eq(accountSync.leaseId, claim.leaseId),
  );
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        paused: platformAccount.paused,
        syncLibrary: platformAccount.syncLibrary,
        username: platformAccount.displayName,
      })
      .from(platformAccount)
      .where(eq(platformAccount.id, claim.accountId))
      .for("no key update");
    const leased = await tx.select({ scope: accountSync.scope }).from(accountSync).where(row);
    if (!account || leased.length === 0) return;
    const isCurrent = !account.paused && account.syncLibrary && account.username === claim.username;
    const update = isCurrent ? await work(tx) : {};
    await tx
      .update(accountSync)
      .set({ leaseId: null, leaseUntil: null, ...update })
      .where(row);
  });
}

const succeeded = (update: SyncUpdate): SyncUpdate => ({
  priorityTier: 1,
  nextSyncAt: inAbout(DAY_MS),
  failures: 0,
  lastErrorCode: null,
  ...update,
});

/** `player_id` stays, or the next owner of a freed name would pass for this player. */
async function forget(tx: Transaction, { accountId }: Claim): Promise<SyncUpdate> {
  await tx.delete(chessRating).where(eq(chessRating.platformAccountId, accountId));
  await tx
    .update(chessProfile)
    .set({ title: null, league: null, puzzleHighest: null, puzzleRushBest: null })
    .where(eq(chessProfile.platformAccountId, accountId));
  return succeeded({ sourceState: "not_found", cursor: {} });
}

async function store(
  tx: Transaction,
  { accountId }: Claim,
  player: ChesscomPlayer | null,
  stats: ChesscomStats | null,
): Promise<void> {
  if (player) {
    const { playerId, ...shown } = player;
    await tx
      .insert(chessProfile)
      .values({ platformAccountId: accountId, playerId, ...shown })
      .onConflictDoUpdate({ target: chessProfile.platformAccountId, set: shown });
  }
  if (!stats) return;
  const { ratings, ...puzzles } = stats;
  await tx.update(chessProfile).set(puzzles).where(eq(chessProfile.platformAccountId, accountId));
  await tx.delete(chessRating).where(
    and(
      eq(chessRating.platformAccountId, accountId),
      notInArray(
        chessRating.mode,
        ratings.map(({ mode }) => mode),
      ),
    ),
  );
  for (const { mode, ...rating } of ratings) {
    await tx
      .insert(chessRating)
      .values({ platformAccountId: accountId, mode, ...rating })
      .onConflictDoUpdate({
        target: [chessRating.platformAccountId, chessRating.mode],
        set: rating,
      });
  }
}

async function readAccount(run: Run, chess: ChesscomApiClient, claim: Claim): Promise<void> {
  const { username, cursor, playerId } = claim;
  const player = await chess.getPlayer(username, cursor.player);
  const isGone =
    player.status === "missing" ||
    // Somebody else has the name now.
    (player.status === "found" && playerId !== null && player.value.playerId !== playerId);
  const stats = isGone ? null : await chess.getStats(username, cursor.stats);
  await inDb(run, (db) =>
    finish(db, claim, async (tx) => {
      if (isGone || !stats || stats.status === "missing") return forget(tx, claim);
      await store(
        tx,
        claim,
        player.status === "found" ? player.value : null,
        stats.status === "found" ? stats.value : null,
      );
      return succeeded({
        sourceState: "visible",
        lastSuccessAt: new Date(),
        cursor: {
          player: player.status === "found" ? player.etag : cursor.player,
          stats: stats.status === "found" ? stats.etag : cursor.stats,
        },
      });
    }),
  );
}

function recordFailure(db: Database, claim: Claim, code: string, retryAfterSeconds = 0) {
  const failures = claim.failures + 1;
  const backoffMs = Math.min(5 * MINUTE_MS * 2 ** Math.min(failures - 1, 10), DAY_MS);
  return finish(db, claim, () => ({
    failures,
    lastErrorCode: code,
    nextSyncAt: inAbout(Math.max(backoffMs, retryAfterSeconds * 1000)),
    // They ask all of us to wait, not only this account. The lease then keeps every run away.
    ...(retryAfterSeconds > 0 && {
      leaseId: QUEUED_LEASE,
      leaseUntil: new Date(Date.now() + retryAfterSeconds * 1000),
    }),
  }));
}

/** One minute's share of Chess.com. Any failure of theirs ends it: the rest stays due. */
export async function syncChess(run: Run, chess: ChesscomApiClient): Promise<number> {
  const started = Date.now();
  const left = await inDb(run, claimChess);
  // Most minutes: nothing is due, so there is nothing to log.
  if (left.length === 0) return 0;
  let handled = 0;
  try {
    for (let claim = left[0]; claim && Date.now() - started < BUDGET_MS; claim = left[0]) {
      left.shift();
      const mine = claim;
      try {
        await readAccount(run, chess, mine);
        handled += 1;
      } catch (error) {
        const { requestId } = run;
        const about = { requestId, scope: CHESS_SCOPE, operation: "readAccount" } as const;
        reportFailure(error, about, "chess_sync_failed");
        const isTheirs = error instanceof ProviderError;
        const code = isTheirs ? error.code : (safeErrorDetails(error).dbCode ?? "INTERNAL");
        const wait = isTheirs ? error.retryAfterSeconds : undefined;
        await inDb(run, (db) => recordFailure(db, mine, code, wait));
        if (isTheirs && code !== "BAD_RESPONSE") break;
      }
    }
  } finally {
    const [next] = left;
    if (next) {
      await inDb(run, (db) =>
        db
          .update(accountSync)
          .set({ leaseId: null, leaseUntil: null })
          .where(and(eq(accountSync.scope, CHESS_SCOPE), eq(accountSync.leaseId, next.leaseId))),
      );
    }
  }
  emitStructuredEvent({
    event: "chess_sync_completed",
    level: "info",
    service: "gaming-ingest",
    provider: "chesscom",
    scope: CHESS_SCOPE,
    outcome: "ok",
    count: handled,
    requestId: run.requestId,
    durationMs: Date.now() - started,
  });
  return handled;
}
