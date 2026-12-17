ALTER TABLE "access_credentials" ADD COLUMN "hint" text;--> statement-breakpoint
ALTER TABLE "access_credentials" ADD COLUMN "last_used_at" timestamp with time zone;