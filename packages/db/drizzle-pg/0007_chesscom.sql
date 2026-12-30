CREATE TABLE "chess_profile" (
	"platform_account_id" text PRIMARY KEY NOT NULL,
	"player_id" text NOT NULL,
	"title" text,
	"league" text,
	"puzzle_highest" integer,
	"puzzle_rush_best" integer
);
--> statement-breakpoint
CREATE TABLE "chess_rating" (
	"platform_account_id" text NOT NULL,
	"mode" text NOT NULL,
	"current" integer NOT NULL,
	"best" integer,
	"wins" integer NOT NULL,
	"losses" integer NOT NULL,
	"draws" integer NOT NULL,
	CONSTRAINT "chess_rating_platform_account_id_mode_pk" PRIMARY KEY("platform_account_id","mode"),
	CONSTRAINT "chess_rating_mode" CHECK ("chess_rating"."mode" in ('rapid', 'blitz', 'bullet', 'daily'))
);
--> statement-breakpoint
ALTER TABLE "account_sync" DROP CONSTRAINT "account_sync_scope";--> statement-breakpoint
ALTER TABLE "platform_account" DROP CONSTRAINT "platform_account_provider";--> statement-breakpoint
ALTER TABLE "chess_profile" ADD CONSTRAINT "chess_profile_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chess_rating" ADD CONSTRAINT "chess_rating_platform_account_id_platform_account_id_fk" FOREIGN KEY ("platform_account_id") REFERENCES "public"."platform_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_sync_chess_due_idx" ON "account_sync" USING btree ("priority_tier","next_sync_at") WHERE "account_sync"."next_sync_at" is not null and "account_sync"."scope" = 'chess';--> statement-breakpoint
ALTER TABLE "account_sync" ADD CONSTRAINT "account_sync_scope" CHECK ("account_sync"."scope" in ('profile', 'library', 'achievements', 'riot_account', 'lol', 'tft', 'chess'));--> statement-breakpoint
ALTER TABLE "platform_account" ADD CONSTRAINT "platform_account_provider" CHECK ("platform_account"."provider" in ('steam', 'riot', 'chesscom'));