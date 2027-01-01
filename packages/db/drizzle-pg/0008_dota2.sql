-- drizzle-kit wrote these statements and put account_sync first. platform_account goes first instead,
-- because every request locks the two in that order, and the other one can deadlock with any of them.
-- One window is left: once a minute, the claim in gaming-ingest's lane.ts reads account_sync and, one
-- round trip later, platform_account. If that meets this migration, Postgres can end it with 40P01,
-- which undoes all of it: run the deploy again.
ALTER TABLE "platform_account" ADD COLUMN "sync_dota2" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE "dota2_match" (
	"platform_account_id" text NOT NULL,
	"match_id" bigint NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"duration_seconds" integer NOT NULL,
	"hero_id" smallint NOT NULL,
	"hero_name" text NOT NULL,
	"game_mode" smallint NOT NULL,
	"is_ranked" boolean NOT NULL,
	"is_radiant" boolean NOT NULL,
	"is_win" boolean NOT NULL,
	"kills" smallint NOT NULL,
	"deaths" smallint NOT NULL,
	"assists" smallint NOT NULL,
	"last_hits" smallint NOT NULL,
	"denies" smallint NOT NULL,
	"gold_per_minute" smallint NOT NULL,
	"experience_per_minute" smallint NOT NULL,
	CONSTRAINT "dota2_match_platform_account_id_match_id_pk" PRIMARY KEY("platform_account_id","match_id"),
	CONSTRAINT "dota2_match_duration" CHECK ("dota2_match"."duration_seconds" > 0)
);
--> statement-breakpoint
ALTER TABLE "dota2_match" ADD CONSTRAINT "dota2_match_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "dota2_match_account_idx" ON "dota2_match" USING btree ("platform_account_id","started_at","match_id");
--> statement-breakpoint
CREATE INDEX "dota2_match_started_at_idx" ON "dota2_match" USING btree ("started_at");
--> statement-breakpoint
ALTER TABLE "account_sync" DROP CONSTRAINT "account_sync_scope";
--> statement-breakpoint
CREATE INDEX "account_sync_dota2_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" = 'dota2';
--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_scope" CHECK ("account_sync"."scope" in ('profile', 'library', 'achievements', 'riot_account', 'lol', 'tft', 'faceit', 'dota2'));
