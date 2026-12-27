ALTER TABLE "account_sync" DROP CONSTRAINT "account_sync_scope";--> statement-breakpoint
ALTER TABLE "game_ownership" ADD COLUMN "achievements_unlocked" integer;--> statement-breakpoint
ALTER TABLE "game_ownership" ADD COLUMN "achievements_total" integer;--> statement-breakpoint
ALTER TABLE "game_ownership" ADD COLUMN "achievements_checked_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "platform_account" ADD COLUMN "sync_achievements" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "account_sync_achievements_due_idx" ON "account_sync" USING btree ("next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" = 'achievements';--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_scope" CHECK ("account_sync"."scope" in ('profile', 'library', 'achievements', 'riot_account', 'lol', 'tft'));--> statement-breakpoint
ALTER TABLE "game_ownership" ADD CONSTRAINT "game_ownership_achievements" CHECK (("game_ownership"."achievements_unlocked" is null) = ("game_ownership"."achievements_total" is null) and ("game_ownership"."achievements_unlocked" is null or "game_ownership"."achievements_unlocked" between 0 and "game_ownership"."achievements_total"));