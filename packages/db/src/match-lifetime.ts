import { sql } from "drizzle-orm";
import type { Database, Transaction } from "./request-database.js";
import { match, matchParticipant, rankSnapshot } from "./schema/index.js";

/**
 * Takes an account out of its matches: deletes each match with no other linked player, and leaves
 * the rest without a trace of who it was. Call it before deleting a Riot account, in the same
 * transaction and after locking the account's row `for update`, so that no sync adds a match
 * in between.
 */
export async function detachMatches(tx: Transaction, accountId: string): Promise<void> {
  const mine = sql`select match_id, started_at from ${matchParticipant}
    where platform_account_id = ${accountId}`;
  // Two players who leave the same match at once would each count on the other to keep it, and
  // it would stay with nobody. So the second waits here, and the statements below see the first.
  await tx.execute(sql`
    select from ${matchParticipant} where (match_id, started_at) in (${mine})
    order by match_id, started_at, participant_no for update`);
  await tx.execute(sql`
    delete from ${match} where (id, started_at) in (${mine}) and not exists (
      select from ${matchParticipant} other
      where other.match_id = ${match.id} and other.started_at = ${match.startedAt}
        and other.platform_account_id <> ${accountId})`);
  await tx.execute(sql`
    update ${matchParticipant} set platform_account_id = null
    where platform_account_id = ${accountId}`);
}

/**
 * Deletes matches and points of the rank chart older than 13 months, oldest first and at most
 * `limit` of each, so that no statement holds its locks for long. Call it again while one of the
 * two counts is `limit`.
 */
export async function deleteExpiredHistory(
  db: Pick<Database, "execute">,
  limit = 1000,
): Promise<{ matches: number; rankSnapshots: number }> {
  const matches = await db.execute(sql`
    delete from ${match} where (id, started_at) in (
      select id, started_at from ${match}
      where started_at < now() - interval '13 months'
      order by started_at, id limit ${limit})`);
  const key = sql`platform_account_id, game, queue, captured_on`;
  const rankSnapshots = await db.execute(sql`
    delete from ${rankSnapshot} where (${key}) in (
      select ${key} from ${rankSnapshot}
      where captured_on < (now() at time zone 'utc' - interval '13 months')::date
      order by captured_on limit ${limit})`);
  return { matches: matches.rowCount ?? 0, rankSnapshots: rankSnapshots.rowCount ?? 0 };
}
