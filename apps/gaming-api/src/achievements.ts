import { eraseAchievements, schema, type Transaction } from "@mytuums-gaming/db";
import { and, eq, sql } from "drizzle-orm";

const { accountSync, ACHIEVEMENTS_SCOPE } = schema;

const syncOf = (accountId: string) =>
  and(eq(accountSync.platformAccountId, accountId), eq(accountSync.scope, ACHIEVEMENTS_SCOPE));

/**
 * What the owner chose. Turning achievements off deletes every count at once and ends the lease of a
 * reading that runs now, whose answer is then dropped. The app login may not delete the row.
 */
export async function chooseAchievements(
  tx: Transaction,
  accountId: string,
  { isOn, isSynced }: { isOn: boolean; isSynced: boolean },
): Promise<void> {
  if (!isOn) {
    await eraseAchievements(tx, accountId);
    await tx
      .update(accountSync)
      .set({
        nextSyncAt: null,
        leaseId: null,
        leaseUntil: null,
        sourceState: "unknown",
        lastSuccessAt: null,
        failures: 0,
        lastErrorCode: null,
      })
      .where(syncOf(accountId));
    return;
  }
  // A failure keeps its wait, and like for a library, no pause or saved setting shortens it.
  const next = sql`coalesce(${accountSync.nextSyncAt}, case
    when ${accountSync.failures} > 0 or ${accountSync.sourceState} = 'private'
    then now() + interval '1 day' else now() end)`;
  await tx
    .insert(accountSync)
    .values({
      platformAccountId: accountId,
      scope: ACHIEVEMENTS_SCOPE,
      nextSyncAt: isSynced ? sql`now()` : null,
    })
    .onConflictDoUpdate({
      target: [accountSync.platformAccountId, accountSync.scope],
      set: { nextSyncAt: isSynced ? next : null },
    });
}
