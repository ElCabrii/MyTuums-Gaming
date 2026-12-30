CREATE TABLE "cs2_elo_snapshot" (
	"platform_account_id" text NOT NULL,
	"captured_on" date NOT NULL,
	"elo" integer NOT NULL,
	"level" smallint NOT NULL,
	CONSTRAINT "cs2_elo_snapshot_platform_account_id_captured_on_pk" PRIMARY KEY("platform_account_id","captured_on")
);
--> statement-breakpoint
CREATE TABLE "cs2_match" (
	"platform_account_id" text NOT NULL,
	"room_id" text NOT NULL,
	"map_number" smallint NOT NULL,
	"finished_at" timestamp (3) with time zone NOT NULL,
	"map" text NOT NULL,
	"result" text NOT NULL,
	"rounds_won" smallint NOT NULL,
	"rounds_lost" smallint NOT NULL,
	"kills" smallint NOT NULL,
	"deaths" smallint NOT NULL,
	"assists" smallint NOT NULL,
	"headshot_percent" smallint NOT NULL,
	"mvps" smallint NOT NULL,
	"adr" real,
	CONSTRAINT "cs2_match_platform_account_id_room_id_map_number_pk" PRIMARY KEY("platform_account_id","room_id","map_number"),
	CONSTRAINT "cs2_match_result" CHECK ("cs2_match"."result" in ('win', 'loss', 'draw')),
	CONSTRAINT "cs2_match_map_number" CHECK ("cs2_match"."map_number" between 1 and 9)
);
--> statement-breakpoint
CREATE TABLE "cs2_profile" (
	"platform_account_id" text PRIMARY KEY NOT NULL,
	"level" smallint,
	"elo" integer,
	"region" text,
	"matches" integer,
	"win_rate_percent" smallint,
	"headshot_percent" smallint,
	"kd_ratio" real
);
--> statement-breakpoint
ALTER TABLE "account_sync" DROP CONSTRAINT "account_sync_scope";--> statement-breakpoint
ALTER TABLE "platform_account" DROP CONSTRAINT "platform_account_provider";--> statement-breakpoint
ALTER TABLE "suppression" DROP CONSTRAINT "suppression_provider";--> statement-breakpoint
ALTER TABLE "cs2_elo_snapshot" ADD CONSTRAINT "cs2_elo_snapshot_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cs2_match" ADD CONSTRAINT "cs2_match_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cs2_profile" ADD CONSTRAINT "cs2_profile_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cs2_elo_snapshot_captured_on_idx" ON "cs2_elo_snapshot" USING btree ("captured_on");--> statement-breakpoint
CREATE INDEX "cs2_match_account_idx" ON "cs2_match" USING btree ("platform_account_id","finished_at","room_id","map_number");--> statement-breakpoint
CREATE INDEX "cs2_match_finished_at_idx" ON "cs2_match" USING btree ("finished_at");--> statement-breakpoint
CREATE INDEX "account_sync_faceit_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" = 'faceit';--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_scope" CHECK ("account_sync"."scope" in ('profile', 'library', 'achievements', 'riot_account', 'lol', 'tft', 'faceit'));--> statement-breakpoint
ALTER TABLE "platform_account" ADD CONSTRAINT "platform_account_provider" CHECK ("platform_account"."provider" in ('steam', 'riot', 'faceit'));--> statement-breakpoint
ALTER TABLE "suppression" ADD CONSTRAINT "suppression_provider" CHECK ("suppression"."provider" in ('steam', 'riot', 'faceit'));