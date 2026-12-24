DROP INDEX "game_ownership_recent_idx";--> statement-breakpoint
CREATE INDEX "account_sync_private_since_idx" ON "account_sync" USING btree ("private_since") WHERE "account_sync"."private_since" is not null;--> statement-breakpoint
CREATE INDEX "game_ownership_external_id_idx" ON "game_ownership" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "game_ownership_recent_idx" ON "game_ownership" USING btree ("platform_account_id",coalesce("last_played_at", to_timestamp(0)),"external_id") WHERE "game_ownership"."removed_at" is null;--> statement-breakpoint
-- Written by hand: accounts that were paused or sync-off before gaming-api did this itself leave the queue.
UPDATE "account_sync" SET "next_sync_at" = NULL
FROM "platform_account"
WHERE "platform_account"."id" = "account_sync"."platform_account_id"
  AND ("platform_account"."paused" OR NOT "platform_account"."sync_library")
  AND "account_sync"."next_sync_at" IS NOT NULL;
