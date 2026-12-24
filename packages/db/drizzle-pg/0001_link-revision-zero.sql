ALTER TABLE "platform_account" DROP CONSTRAINT "platform_account_revisions";--> statement-breakpoint
ALTER TABLE "platform_account" ALTER COLUMN "link_revision" SET DEFAULT 0;--> statement-breakpoint
ALTER TABLE "platform_account" ADD CONSTRAINT "platform_account_revisions" CHECK ("platform_account"."link_revision" >= 0 and "platform_account"."rev" >= 1);