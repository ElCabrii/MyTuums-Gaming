import { eraseAchievements, schema, type Transaction } from "@mytuums-gaming/db";
import { and, eq, sql } from "drizzle-orm";

const { accountSync, dota2Match, ACHIEVEMENTS_SCOPE, DOTA2_SCOPE } = schema;

/** What is off until its owner asks for it, and how its data is deleted when they stop. */
const CHOICES = {
  [ACHIEVEMENTS_SCOPE]: eraseAchievements,
  [DOTA2_SCOPE]: async (tx: Transaction, accountId: string) => {
    await tx.delete(dota2Match).where(eq(dota2Match.platformAccountId, accountId));
  },
};

/**
 * What the owner chose. Turning it off deletes what was stored at once and ends the lease of a
 * reading that runs now, whose answer is then dropped. The app login may not delete the row.
 */
export async function chooseScope(
  tx: Transaction,
  accountId: string,
  scope: keyof typeof CHOICES,
  { isOn, isSynced }: { isOn: boolean; isSynced: boolean },
): Promise<void> {
  if (!isOn) {
    await CHOICES[scope](tx, accountId);
    await tx
      .update(accountSync)
      .set({
        cursor: {},
        nextSyncAt: null,
        leaseId: null,
        leaseUntil: null,
        sourceState: "unknown",
        lastSuccessAt: null,
        failures: 0,
        lastErrorCode: null,
      })
      .where(and(eq(accountSync.platformAccountId, accountId), eq(accountSync.scope, scope)));
    return;
  }
  // A failure keeps its wait, and like for a library, no pause or saved setting shortens it. Nor does
  // one shorten the day between two readings of Dota 2. Off and on again does: that starts anew.
  const due =
    scope === DOTA2_SCOPE
      ? sql`coalesce(${accountSync.lastSuccessAt} + interval '1 day', now())`
      : sql`now()`;
  const next = sql`coalesce(${accountSync.nextSyncAt}, case
    when ${accountSync.failures} > 0 or ${accountSync.sourceState} = 'private'
    then now() + interval '1 day' else ${due} end)`;
  await tx
    .insert(accountSync)
    .values({
      platformAccountId: accountId,
      scope,
      nextSyncAt: isSynced ? sql`now()` : null,
    })
    .onConflictDoUpdate({
      target: [accountSync.platformAccountId, accountSync.scope],
      set: { nextSyncAt: isSynced ? next : null },
    });
}
