CREATE TABLE "inbox_saved_replies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "kind" text DEFAULT 'mention' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "post_target_id" uuid;--> statement-breakpoint
ALTER TABLE "inbox_saved_replies" ADD CONSTRAINT "inbox_saved_replies_created_by_auth_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_saved_replies" ADD CONSTRAINT "saved_reply_workspace_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "saved_reply_workspace" ON "inbox_saved_replies" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_post_target_id_post_targets_id_fk" FOREIGN KEY ("post_target_id") REFERENCES "public"."post_targets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
UPDATE "inbox_threads" t SET "kind" = 'review' FROM "social_accounts" a WHERE a."id" = t."account_id" AND a."provider" = 'google_business';--> statement-breakpoint
UPDATE "inbox_threads" t SET "post_target_id" = pt."id", "kind" = 'comment' FROM "post_targets" pt WHERE pt."account_id" = t."account_id" AND pt."external_id" = t."external_id" AND t."kind" <> 'review';
