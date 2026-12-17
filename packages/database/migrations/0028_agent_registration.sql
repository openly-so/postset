ALTER TABLE "oauth_interactions" ALTER COLUMN "credential_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_interactions" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "oauth_interactions" ADD COLUMN "client_name" text;