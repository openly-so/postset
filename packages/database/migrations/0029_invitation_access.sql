ALTER TABLE "organization_invitations" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD COLUMN "account_scope" uuid[];--> statement-breakpoint
ALTER TABLE "organization_invitations" ADD COLUMN "can_self_approve" boolean DEFAULT false NOT NULL;