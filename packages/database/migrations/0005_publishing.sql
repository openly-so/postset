CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "post_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"reviewer_id" text NOT NULL,
	"decision" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "post_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"account_generation" integer NOT NULL,
	"include_media" boolean DEFAULT true NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"external_id" text,
	"failure" text,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_targets_id_workspace_id_organization_id_unique" UNIQUE("id","workspace_id","organization_id"),
	CONSTRAINT "post_targets_post_id_account_id_unique" UNIQUE("post_id","account_id"),
	CONSTRAINT "post_target_status" CHECK ("post_targets"."status" in ('pending_approval','scheduled','publishing','published','retrying','failed','canceled','outcome_unknown')),
	CONSTRAINT "post_target_published" CHECK ("post_targets"."status" != 'published' or ("post_targets"."published_at" is not null and "post_targets"."external_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "publish_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"status" text NOT NULL,
	"failure" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "publish_attempts_job_id_sequence_unique" UNIQUE("job_id","sequence")
);
--> statement-breakpoint
CREATE TABLE "scheduled_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"dispatch_after" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"lease" uuid,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_jobs_target_id_unique" UNIQUE("target_id"),
	CONSTRAINT "publish_job_lease" CHECK (("scheduled_jobs"."status" = 'running') = ("scheduled_jobs"."lease" is not null and "scheduled_jobs"."lease_until" is not null)),
	CONSTRAINT "publish_job_state" CHECK ("scheduled_jobs"."status" in ('pending','running','complete','canceled'))
);
--> statement-breakpoint
CREATE TABLE "social_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"label" text NOT NULL,
	"username" text,
	"status" text DEFAULT 'connected' NOT NULL,
	"scopes" text[] NOT NULL,
	"credentials" text,
	"generation" integer DEFAULT 1 NOT NULL,
	"refresh_claim" uuid,
	"refresh_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_accounts_id_workspace_id_organization_id_unique" UNIQUE("id","workspace_id","organization_id"),
	CONSTRAINT "social_accounts_workspace_id_provider_external_id_unique" UNIQUE("workspace_id","provider","external_id"),
	CONSTRAINT "social_account_state" CHECK ("social_accounts"."status" in ('connected','reauthorization_required','disconnected')),
	CONSTRAINT "social_account_credentials" CHECK ("social_accounts"."status" != 'connected' or "social_accounts"."credentials" is not null)
);
--> statement-breakpoint
CREATE TABLE "social_oauth_attempts" (
	"digest" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"verifier" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "scheduled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "submitted_by" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "immediate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_workspace_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_approvals" ADD CONSTRAINT "post_approvals_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_approvals" ADD CONSTRAINT "post_approvals_reviewer_id_auth_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_targets" ADD CONSTRAINT "post_target_post_org_fk" FOREIGN KEY ("post_id","workspace_id","organization_id") REFERENCES "public"."posts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_targets" ADD CONSTRAINT "post_target_account_org_fk" FOREIGN KEY ("account_id","workspace_id","organization_id") REFERENCES "public"."social_accounts"("id","workspace_id","organization_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_attempts" ADD CONSTRAINT "publish_attempts_job_id_scheduled_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."scheduled_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_jobs" ADD CONSTRAINT "publish_job_target_org_fk" FOREIGN KEY ("target_id","workspace_id","organization_id") REFERENCES "public"."post_targets"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_accounts" ADD CONSTRAINT "social_account_workspace_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_oauth_attempts" ADD CONSTRAINT "social_oauth_workspace_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "social_oauth_attempts" ADD CONSTRAINT "social_oauth_member_org_fk" FOREIGN KEY ("user_id","organization_id") REFERENCES "public"."organization_memberships"("user_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_org_created" ON "outbox_events" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "outbox_pending" ON "outbox_events" USING btree ("created_at") WHERE "outbox_events"."delivered_at" is null;--> statement-breakpoint
CREATE INDEX "post_approval_post" ON "post_approvals" USING btree ("post_id","created_at");--> statement-breakpoint
CREATE INDEX "post_target_account_status" ON "post_targets" USING btree ("account_id","status");--> statement-breakpoint
CREATE INDEX "publish_job_due" ON "scheduled_jobs" USING btree ("due_at","dispatch_after") WHERE "scheduled_jobs"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "publish_job_running_lease" ON "scheduled_jobs" USING btree ("lease_until") WHERE "scheduled_jobs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "social_oauth_expires" ON "social_oauth_attempts" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_submitted_by_auth_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_reviewed_by_auth_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "posts_workspace_schedule" ON "posts" USING btree ("workspace_id","scheduled_at");--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_status" CHECK ("posts"."status" in ('draft','pending_approval','scheduled','publishing','published','partially_published','failed','canceled','outcome_unknown'));