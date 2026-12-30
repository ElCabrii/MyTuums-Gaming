import { schema, type Database, type Transaction } from "@mytuums-gaming/db";
import type { AchievementCount } from "@mytuums-gaming/providers";
import { and, asc, desc, eq, isNull, lt, lte, or, sql } from "drizzle-orm";

// How many achievements each Steam game has and how many the player unlocked: two numbers a game.
// Which ones, and when, is never stored. gaming-api turns them on and off.

const { accountSync, gameOwnership, platformAccount, ACHIEVEMENTS_SCOPE } = schema;

/** One call to Steam each, so at most 14,400 a day beside those of the libraries. */
const CLAIMS_PER_RUN = 10;

/** The accounts that have waited longest. `account_sync_achievements_due_idx` serves only this. */
export function findDueAchievements(db: Pick<Database, "select">) {
  return db
    .select({
      accountId: platformAccount.id,
      steamId64: platformAccount.providerAccountId,
      scope: accountSync.scope,
      priorityTier: accountSync.priorityTier,
      sourceState: accountSync.sourceState,
      failures: accountSync.failures,
    })
    .from(accountSync)
    .innerJoin(platformAccount, eq(platformAccount.id, accountSync.platformAccountId))
    .where(
      and(
        lte(accountSync.nextSyncAt, sql`now()`),
        or(isNull(accountSync.leaseUntil), lt(accountSync.leaseUntil, sql`now()`)),
        // Written out: a parameter would not match the condition of the index.
        sql`${accountSync.scope} = 'achievements'`,
        eq(platformAccount.paused, false),
        eq(platformAccount.syncLibrary, true),
        eq(platformAccount.syncAchievements, true),
      ),
    )
    .orderBy(asc(accountSync.nextSyncAt))
    .limit(CLAIMS_PER_RUN)
    .for("update", { of: accountSync, skipLocked: true });
}

/**
 * The games to ask about, last played first: played since they were counted, or counted a month
 * ago. One without achievements, or that Steam does not know, waits until it is played again.
 * Games never played have none unlocked and are left out, unless Steam hides all playtime.
 */
export function findUncountedGames(db: Pick<Database, "select">, accountId: string, limit: number) {
  const { achievementsCheckedAt: checkedAt, achievementsTotal: total } = gameOwnership;
  return db
    .select({
      externalId: gameOwnership.externalId,
      playtimeMinutes: gameOwnership.playtimeMinutes,
      unlocked: gameOwnership.achievementsUnlocked,
      total,
    })
    .from(gameOwnership)
    .where(
      and(
        eq(gameOwnership.platformAccountId, accountId),
        isNull(gameOwnership.removedAt),
        sql`(${checkedAt} is null or (${total} > 0 and ${checkedAt} < now() - interval '30 days'))`,
        sql`(${gameOwnership.playtimeMinutes} > 0 or not exists (
          select from ${gameOwnership} as played
          where played.platform_account_id = ${accountId}
            and played.removed_at is null and played.playtime_minutes > 0
        ))`,
      ),
    )
    .orderBy(
      desc(schema.lastPlayedOrNever(gameOwnership.lastPlayedAt)),
      desc(gameOwnership.externalId),
    )
    .limit(limit);
}
export type UncountedGame = Awaited<ReturnType<typeof findUncountedGames>>[number];

/** A game played while Steam answered is left to be counted again, and one removed since stays empty. */
export async function storeCounts(
  tx: Transaction,
  accountId: string,
  games: UncountedGame[],
  counts: ReadonlyMap<string, AchievementCount | null>,
): Promise<void> {
  // A game that Steam left out of its answer keeps what it had. It still counts as asked, or it
  // would be asked about every minute.
  const counted = games.map((game) => ({
    ...game,
    count: counts.has(game.externalId) ? counts.get(game.externalId) : game,
  }));
  const column = <T>(of: (game: (typeof counted)[number]) => T) => sql.param(counted.map(of));
  await tx.execute(sql`
    update game_ownership as owned
    set achievements_unlocked = counted.unlocked, achievements_total = counted.total,
      achievements_checked_at = now()
    from unnest(
      ${column((game) => game.externalId)}::text[],
      ${column((game) => game.playtimeMinutes)}::int[],
      ${column(({ count }) => count?.unlocked ?? null)}::int[],
      ${column(({ count }) => count?.total ?? null)}::int[]
    ) as counted (external_id, playtime_minutes, unlocked, total)
    where owned.platform_account_id = ${accountId} and owned.provider = 'steam'
      and owned.external_id = counted.external_id and owned.removed_at is null
      and owned.playtime_minutes = counted.playtime_minutes`);
}

/** After a library sync: the games it found played are counted next. A failure keeps its wait. */
export async function queueAchievements(tx: Transaction, accountId: string): Promise<void> {
  await tx
    .update(accountSync)
    .set({ nextSyncAt: sql`now()` })
    .where(
      and(
        eq(accountSync.platformAccountId, accountId),
        eq(accountSync.scope, ACHIEVEMENTS_SCOPE),
        isNull(accountSync.nextSyncAt),
      ),
    );
}
