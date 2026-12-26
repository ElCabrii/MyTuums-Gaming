CREATE TABLE "current_rank" (
	"platform_account_id" text NOT NULL,
	"game" text NOT NULL,
	"queue" text NOT NULL,
	"region" text NOT NULL,
	"tier" text NOT NULL,
	"division" text,
	"league_points" integer NOT NULL,
	"wins" integer NOT NULL,
	"losses" integer NOT NULL,
	"captured_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "current_rank_platform_account_id_game_queue_pk" PRIMARY KEY("platform_account_id","game","queue"),
	CONSTRAINT "current_rank_game" CHECK ("current_rank"."game" in ('lol', 'tft'))
);
--> statement-breakpoint
CREATE TABLE "match" (
	"id" text NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"game" text NOT NULL,
	"platform" text NOT NULL,
	"provider_match_id" text NOT NULL,
	"queue_id" integer NOT NULL,
	"patch" text NOT NULL,
	"duration_seconds" integer NOT NULL,
	"set_number" smallint,
	"is_remake" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "match_id_started_at_pk" PRIMARY KEY("id","started_at"),
	CONSTRAINT "match_provider_match_unique" UNIQUE("provider_match_id","started_at"),
	CONSTRAINT "match_game" CHECK ("match"."game" in ('lol', 'tft'))
);
--> statement-breakpoint
CREATE TABLE "match_participant" (
	"match_id" text NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"participant_no" smallint NOT NULL,
	"platform_account_id" text,
	"team_no" smallint,
	"result" text,
	"placement" smallint,
	"unit_id" text,
	"kills" integer,
	"deaths" integer,
	"assists" integer,
	"cs" integer,
	"traits" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "match_participant_match_id_started_at_participant_no_pk" PRIMARY KEY("match_id","started_at","participant_no"),
	CONSTRAINT "match_participant_result" CHECK ("match_participant"."result" is null or "match_participant"."result" in ('win', 'loss', 'remake')),
	CONSTRAINT "match_participant_placement" CHECK ("match_participant"."placement" is null or "match_participant"."placement" between 1 and 8)
);
--> statement-breakpoint
CREATE TABLE "privacy_epoch" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"epoch" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "privacy_epoch_single_row" CHECK ("privacy_epoch"."id")
);
--> statement-breakpoint
CREATE TABLE "rank_snapshot" (
	"platform_account_id" text NOT NULL,
	"game" text NOT NULL,
	"queue" text NOT NULL,
	"region" text NOT NULL,
	"tier" text NOT NULL,
	"division" text,
	"league_points" integer NOT NULL,
	"wins" integer NOT NULL,
	"losses" integer NOT NULL,
	"captured_on" date NOT NULL,
	CONSTRAINT "rank_snapshot_platform_account_id_game_queue_captured_on_pk" PRIMARY KEY("platform_account_id","game","queue","captured_on"),
	CONSTRAINT "rank_snapshot_game" CHECK ("rank_snapshot"."game" in ('lol', 'tft'))
);
--> statement-breakpoint
CREATE TABLE "suppression" (
	"provider" text NOT NULL,
	"id_namespace" text NOT NULL,
	"key_version" smallint NOT NULL,
	"account_hmac" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppression_provider_id_namespace_key_version_account_hmac_pk" PRIMARY KEY("provider","id_namespace","key_version","account_hmac"),
	CONSTRAINT "suppression_provider" CHECK ("suppression"."provider" in ('steam', 'riot'))
);
--> statement-breakpoint
DROP INDEX "account_sync_due_idx";--> statement-breakpoint
ALTER TABLE "current_rank" ADD CONSTRAINT "current_rank_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_participant" ADD CONSTRAINT "match_participant_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "match_participant" ADD CONSTRAINT "match_participant_match_fk" FOREIGN KEY ("match_id","started_at") REFERENCES "public"."match"("id","started_at") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rank_snapshot" ADD CONSTRAINT "rank_snapshot_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "match_started_at_idx" ON "match" USING btree ("started_at","id");--> statement-breakpoint
CREATE INDEX "match_participant_account_idx" ON "match_participant" USING btree ("platform_account_id","started_at","match_id") WHERE "match_participant"."platform_account_id" is not null;--> statement-breakpoint
CREATE INDEX "rank_snapshot_captured_on_idx" ON "rank_snapshot" USING btree ("captured_on");--> statement-breakpoint
CREATE INDEX "account_sync_steam_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" in ('profile', 'library');--> statement-breakpoint
CREATE INDEX "account_sync_riot_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" in ('riot_account', 'lol', 'tft');--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_scope" CHECK ("account_sync"."scope" in ('profile', 'library', 'riot_account', 'lol', 'tft'));--> statement-breakpoint
-- Written by hand: the only row there will ever be. The app login may raise the epoch, not add or remove a row.
INSERT INTO "privacy_epoch" ("id", "epoch") VALUES (true, 1) ON CONFLICT DO NOTHING;
