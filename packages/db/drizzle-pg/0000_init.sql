CREATE TABLE "account_sync" (
	"platform_account_id" text NOT NULL,
	"scope" text NOT NULL,
	"region" text,
	"platform_routing" text,
	"priority_tier" smallint DEFAULT 1 NOT NULL,
	"source_state" text DEFAULT 'unknown' NOT NULL,
	"private_since" timestamp (3) with time zone,
	"cursor" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"next_sync_at" timestamp (3) with time zone,
	"lease_id" text,
	"lease_until" timestamp (3) with time zone,
	"last_success_at" timestamp (3) with time zone,
	"last_manual_refresh_at" timestamp (3) with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	CONSTRAINT "account_sync_platform_account_id_scope_pk" PRIMARY KEY("platform_account_id","scope"),
	CONSTRAINT "account_sync_priority_tier" CHECK ("account_sync"."priority_tier" between 0 and 3),
	CONSTRAINT "account_sync_source_state" CHECK ("account_sync"."source_state" in ('unknown', 'visible', 'private', 'not_found')),
	CONSTRAINT "account_sync_lease" CHECK (("account_sync"."lease_id" is null) = ("account_sync"."lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "ended_link" (
	"link_id" text PRIMARY KEY NOT NULL,
	"ended_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "environment_identity" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"environment" text NOT NULL,
	"service" text DEFAULT 'gaming' NOT NULL,
	CONSTRAINT "environment_identity_single_row" CHECK ("environment_identity"."id"),
	CONSTRAINT "environment_identity_environment" CHECK ("environment_identity"."environment" in ('development', 'test', 'preview', 'production')),
	CONSTRAINT "environment_identity_service" CHECK ("environment_identity"."service" = 'gaming')
);
--> statement-breakpoint
CREATE TABLE "game_external_id" (
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"game_title_id" text,
	"provider_name" text,
	"icon_hash" text,
	"igdb_status" text DEFAULT 'pending' NOT NULL,
	"igdb_checked_at" timestamp (3) with time zone,
	CONSTRAINT "game_external_id_provider_external_id_pk" PRIMARY KEY("provider","external_id"),
	CONSTRAINT "game_external_id_provider" CHECK ("game_external_id"."provider" in ('steam', 'riot', 'epic')),
	CONSTRAINT "game_external_id_igdb_status" CHECK ("game_external_id"."igdb_status" in ('pending', 'matched', 'miss', 'ambiguous'))
);
--> statement-breakpoint
CREATE TABLE "game_ownership" (
	"platform_account_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"playtime_minutes" integer DEFAULT 0 NOT NULL,
	"playtime_2w_minutes" integer DEFAULT 0 NOT NULL,
	"last_played_at" timestamp (3) with time zone,
	"first_seen_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"synced_at" timestamp (3) with time zone NOT NULL,
	"removed_at" timestamp (3) with time zone,
	CONSTRAINT "game_ownership_platform_account_id_provider_external_id_pk" PRIMARY KEY("platform_account_id","provider","external_id"),
	CONSTRAINT "game_ownership_playtime" CHECK ("game_ownership"."playtime_minutes" >= 0 and "game_ownership"."playtime_2w_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "game_title" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"igdb_id" integer,
	"has_stats" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_title_id" CHECK ("game_title"."id" ~ '^[a-z0-9][a-z0-9-]{0,47}$')
);
--> statement-breakpoint
CREATE TABLE "openid_nonce" (
	"nonce_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_account" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"id_namespace" text DEFAULT 'global' NOT NULL,
	"provider_account_id" text NOT NULL,
	"display_name" text NOT NULL,
	"tag_line" text,
	"search_key" text,
	"link_id" text NOT NULL,
	"link_revision" integer DEFAULT 1 NOT NULL,
	"linked_at" timestamp (3) with time zone NOT NULL,
	"public_profile" boolean DEFAULT false NOT NULL,
	"sync_library" boolean DEFAULT true NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"rev" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_account_link_id_unique" UNIQUE("link_id"),
	CONSTRAINT "platform_account_provider_account_unique" UNIQUE("provider","id_namespace","provider_account_id"),
	CONSTRAINT "platform_account_provider" CHECK ("platform_account"."provider" in ('steam', 'riot')),
	CONSTRAINT "platform_account_revisions" CHECK ("platform_account"."link_revision" >= 1 and "platform_account"."rev" >= 1)
);
--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_external_id" ADD CONSTRAINT "game_external_id_game_title_id_game_title_id_fk" FOREIGN KEY ("game_title_id") REFERENCES "public"."game_title"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_ownership" ADD CONSTRAINT "game_ownership_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_ownership" ADD CONSTRAINT "game_ownership_external_id_fk" FOREIGN KEY ("provider","external_id") REFERENCES "public"."game_external_id"("provider","external_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_sync_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null;--> statement-breakpoint
CREATE INDEX "ended_link_ended_at_idx" ON "ended_link" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "game_external_id_game_title_idx" ON "game_external_id" USING btree ("game_title_id");--> statement-breakpoint
CREATE INDEX "game_external_id_pending_idx" ON "game_external_id" USING btree ("provider","external_id") WHERE "game_external_id"."igdb_status" = 'pending';--> statement-breakpoint
CREATE INDEX "game_ownership_playtime_idx" ON "game_ownership" USING btree ("platform_account_id","playtime_minutes","external_id") WHERE "game_ownership"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "game_ownership_recent_idx" ON "game_ownership" USING btree ("platform_account_id","last_played_at","external_id") WHERE "game_ownership"."removed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "game_title_igdb_id_unique" ON "game_title" USING btree ("igdb_id") WHERE "game_title"."igdb_id" is not null;--> statement-breakpoint
CREATE INDEX "openid_nonce_expires_at_idx" ON "openid_nonce" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "platform_account_search_idx" ON "platform_account" USING btree ("provider","search_key") WHERE "platform_account"."search_key" is not null;