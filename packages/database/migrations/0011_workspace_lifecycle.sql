CREATE TABLE "workspace_deletions" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"purged_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"from_organization_id" uuid NOT NULL,
	"to_organization_id" uuid NOT NULL,
	"sender_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "workspace_transfer_state" CHECK ("workspace_transfers"."status" in ('pending','accepted','rejected','canceled','expired')),
	CONSTRAINT "workspace_transfer_distinct_org" CHECK ("workspace_transfers"."from_organization_id" <> "workspace_transfers"."to_organization_id")
);
--> statement-breakpoint
ALTER TABLE "media_assets" ADD COLUMN "storage_organization_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_deletions" ADD CONSTRAINT "workspace_deletions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_transfers" ADD CONSTRAINT "workspace_transfers_from_organization_id_organizations_id_fk" FOREIGN KEY ("from_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_transfers" ADD CONSTRAINT "workspace_transfers_to_organization_id_organizations_id_fk" FOREIGN KEY ("to_organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_transfers" ADD CONSTRAINT "workspace_transfers_sender_id_auth_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_transfers" ADD CONSTRAINT "workspace_transfers_recipient_id_auth_users_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_transfer_open" ON "workspace_transfers" USING btree ("workspace_id") WHERE "workspace_transfers"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "workspace_transfer_recipient" ON "workspace_transfers" USING btree ("to_organization_id","recipient_id","created_at");--> statement-breakpoint
ALTER TABLE posts ALTER CONSTRAINT posts_workspace_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE media_assets ALTER CONSTRAINT media_workspace_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE post_media ALTER CONSTRAINT post_media_post_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE post_media ALTER CONSTRAINT post_media_asset_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE social_accounts ALTER CONSTRAINT social_account_workspace_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE post_targets ALTER CONSTRAINT post_target_post_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE post_targets ALTER CONSTRAINT post_target_account_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE scheduled_jobs ALTER CONSTRAINT publish_job_target_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE outbox_events ALTER CONSTRAINT outbox_workspace_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE inbox_threads ALTER CONSTRAINT inbox_thread_account_org_fk DEFERRABLE INITIALLY IMMEDIATE;
--> statement-breakpoint
ALTER TABLE inbox_messages ALTER CONSTRAINT inbox_message_thread_org_fk DEFERRABLE INITIALLY IMMEDIATE;
