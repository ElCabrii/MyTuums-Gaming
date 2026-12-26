import { RIOT_SYNC_SCOPES } from "@mytuums-gaming/db/schema";
import * as z from "zod";

// What other Workers may import from this one: `@mytuums-gaming/gaming-ingest/messages`.

/** `platform_account.id`, which is random. A PUUID is longer, so it cannot pass for one. */
const accountIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16}$/);

/**
 * "This part of this account is due": the one message of both queues. The queue it is sent to is
 * its priority. Strict, so that no PUUID and no name can travel along.
 *
 * `account_sync` is the truth, and a message only makes it happen sooner. So commit the row first,
 * with `next_sync_at` at or before now, and then send. A message for a row that is not due is
 * dropped, and a due row whose message was lost is queued by the Cron.
 */
export const riotSyncMessageSchema = z.strictObject({
  kind: z.literal("sync"),
  platformAccountId: accountIdSchema,
  scope: z.enum(RIOT_SYNC_SCOPES),
});
export type RiotSyncMessage = z.infer<typeof riotSyncMessageSchema>;
export type RiotSyncScope = RiotSyncMessage["scope"];

/** What the `RiotBackfill` Workflow starts with. Only gaming-ingest starts one. */
export const riotBackfillParamsSchema = z.strictObject({
  platformAccountId: accountIdSchema,
  game: z.enum(["lol", "tft"]),
});
export type RiotBackfillParams = z.infer<typeof riotBackfillParamsSchema>;

/**
 * The `lease_id` of a row that waits in a queue. Any other lease means that a sync is running. A
 * message on the interactive queue takes over a row that waits in the background one.
 */
export const QUEUED_LEASE = "queued";
