DROP INDEX "match_participant_account_idx";--> statement-breakpoint
ALTER TABLE "match_participant" ALTER COLUMN "platform_account_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "match_participant_account_idx" ON "match_participant" USING btree ("platform_account_id","started_at","match_id");