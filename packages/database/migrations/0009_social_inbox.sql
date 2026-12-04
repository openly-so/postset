CREATE TABLE "inbox_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"external_id" text,
	"reply_external_id" text,
	"direction" text NOT NULL,
	"body" text NOT NULL,
	"author" text NOT NULL,
	"created_by" text,
	"credential_id" uuid,
	"family_id" uuid,
	"generation" integer,
	"request_id" uuid,
	"status" text NOT NULL,
	"failure" text,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"lease" uuid,
	"lease_until" timestamp with time zone,
	"started_sending" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_messages_account_id_external_id_unique" UNIQUE("account_id","external_id"),
	CONSTRAINT "inbox_messages_thread_id_request_id_unique" UNIQUE("thread_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "inbox_sync" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"newest_id" text,
	"pending_newest_id" text,
	"page_token" text,
	"lease" uuid,
	"lease_until" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"failure" text
);
--> statement-breakpoint
CREATE TABLE "inbox_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"author" text NOT NULL,
	"snippet" text NOT NULL,
	"assigned_to" text,
	"resolved_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_threads_id_account_id_workspace_id_organization_id_unique" UNIQUE("id","account_id","workspace_id","organization_id"),
	CONSTRAINT "inbox_threads_account_id_external_id_unique" UNIQUE("account_id","external_id")
);
--> statement-breakpoint
ALTER TABLE "social_accounts" ADD COLUMN "inbox_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_messages_created_by_auth_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD CONSTRAINT "inbox_message_thread_org_fk" FOREIGN KEY ("thread_id","account_id","workspace_id","organization_id") REFERENCES "public"."inbox_threads"("id","account_id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_sync" ADD CONSTRAINT "inbox_sync_account_id_social_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."social_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_thread_account_org_fk" FOREIGN KEY ("account_id","workspace_id","organization_id") REFERENCES "public"."social_accounts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_thread_assignee_org_fk" FOREIGN KEY ("assigned_to","organization_id") REFERENCES "public"."organization_memberships"("user_id","organization_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbox_message_thread_time" ON "inbox_messages" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "inbox_message_due" ON "inbox_messages" USING btree ("due_at") WHERE "inbox_messages"."status" in ('pending','sending');--> statement-breakpoint
CREATE INDEX "inbox_sync_due" ON "inbox_sync" USING btree ("due_at");--> statement-breakpoint
CREATE INDEX "inbox_thread_org_updated" ON "inbox_threads" USING btree ("organization_id","updated_at");