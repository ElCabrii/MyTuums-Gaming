import { and, eq, isNotNull, or } from "drizzle-orm";
import type { Transaction } from "./request-database.js";
import { gameOwnership } from "./schema/index.js";

/** What a game holds once nothing is known of its achievements. */
export const UNCOUNTED = {
  achievementsUnlocked: null,
  achievementsTotal: null,
  achievementsCheckedAt: null,
};

/** When Steam says that they are private, and when their owner turns them off. */
export async function eraseAchievements(tx: Transaction, accountId: string): Promise<void> {
  await tx
    .update(gameOwnership)
    .set(UNCOUNTED)
    .where(
      and(
        eq(gameOwnership.platformAccountId, accountId),
        // Both: a game played since its last count has numbers and no date.
        or(
          isNotNull(gameOwnership.achievementsUnlocked),
          isNotNull(gameOwnership.achievementsCheckedAt),
        ),
      ),
    );
}
