import { sql } from "drizzle-orm";
import type { Database } from "./request-database.js";

/**
 * Makes linking and unlinking one `linkId` wait for each other until the
 * transaction ends. Both take it first: the unlink then writes `ended_link`, and
 * the link then reads it, so a link that arrives late always sees the unlink.
 */
export async function lockLink(tx: Pick<Database, "execute">, linkId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${linkId}, 0))`);
}
