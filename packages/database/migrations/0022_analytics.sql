CREATE TABLE "account_metrics" (
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"day" text NOT NULL,
	"followers" integer NOT NULL,
	"collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_metrics_account_id_day_unique" UNIQUE("account_id","day"),
	CONSTRAINT "account_metrics_day" CHECK ("account_metrics"."day" ~ '^\d{4}-\d{2}-\d{2}$')
);
--> statement-breakpoint
CREATE TABLE "post_metrics" (
	"target_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"day" text NOT NULL,
	"impressions" integer NOT NULL,
	"engagements" integer NOT NULL,
	"collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_metrics_target_id_day_unique" UNIQUE("target_id","day"),
	CONSTRAINT "post_metrics_day" CHECK ("post_metrics"."day" ~ '^\d{4}-\d{2}-\d{2}$')
);
--> statement-breakpoint
ALTER TABLE "account_metrics" ADD CONSTRAINT "account_metrics_account_id_social_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."social_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_metrics" ADD CONSTRAINT "account_metrics_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_metrics" ADD CONSTRAINT "post_metrics_target_id_post_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."post_targets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_metrics" ADD CONSTRAINT "post_metrics_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_metrics_workspace_day" ON "account_metrics" USING btree ("workspace_id","day");--> statement-breakpoint
CREATE INDEX "post_metrics_workspace_day" ON "post_metrics" USING btree ("workspace_id","day");