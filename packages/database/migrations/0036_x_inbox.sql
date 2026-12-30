CREATE TABLE "x_chat_access" (
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"period" uuid DEFAULT gen_random_uuid() NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text NOT NULL,
	"consent" text NOT NULL,
	"actor" text NOT NULL,
	"cost" integer NOT NULL,
	"application" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x_chat_access_account_id_unique" UNIQUE("account_id")
);
--> statement-breakpoint
CREATE TABLE "x_chat_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"period" uuid NOT NULL,
	"external_id" text NOT NULL,
	"conversation" text NOT NULL,
	"sequence" text,
	"message_id" text,
	"direction" text NOT NULL,
	"request" boolean DEFAULT false NOT NULL,
	"accepted" boolean DEFAULT false NOT NULL,
	"encrypted" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "x_chat_items_account_id_sequence_unique" UNIQUE("account_id","sequence"),
	CONSTRAINT "x_chat_items_account_id_message_id_direction_unique" UNIQUE("account_id","message_id","direction")
);
--> statement-breakpoint
CREATE TABLE "x_chat_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"operation" text NOT NULL,
	"message_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x_chat_operations_organization_id_external_id_operation_message_id_unique" UNIQUE("organization_id","external_id","operation","message_id")
);
--> statement-breakpoint
CREATE TABLE "x_subscription_refs" (
	"account_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"period" uuid,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x_subscription_refs_subscription_id_account_id_unique" UNIQUE("subscription_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "x_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"application" text NOT NULL,
	"external_id" text NOT NULL,
	"webhook" text NOT NULL,
	"event" text NOT NULL,
	"tag" uuid DEFAULT gen_random_uuid() NOT NULL,
	"remote_id" text,
	"desired" boolean DEFAULT true NOT NULL,
	"observed" text DEFAULT 'unknown' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"pending_at" timestamp with time zone DEFAULT now(),
	"expires_at" timestamp with time zone,
	"cleanup" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "x_subscriptions_tag_unique" UNIQUE("tag"),
	CONSTRAINT "x_subscriptions_application_external_id_event_webhook_unique" UNIQUE("application","external_id","event","webhook")
);
--> statement-breakpoint
ALTER TABLE "credit_reservations" DROP CONSTRAINT "credit_reservation_state";--> statement-breakpoint
ALTER TABLE "social_oauth_attempts" ADD COLUMN "chat" jsonb;--> statement-breakpoint
ALTER TABLE "x_chat_access" ADD CONSTRAINT "x_chat_account_fk" FOREIGN KEY ("account_id","workspace_id","organization_id") REFERENCES "public"."social_accounts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x_chat_items" ADD CONSTRAINT "x_item_account_fk" FOREIGN KEY ("account_id","workspace_id","organization_id") REFERENCES "public"."social_accounts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD CONSTRAINT "x_chat_operations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x_subscription_refs" ADD CONSTRAINT "x_subscription_refs_subscription_id_x_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."x_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x_subscription_refs" ADD CONSTRAINT "x_ref_account_fk" FOREIGN KEY ("account_id","workspace_id","organization_id") REFERENCES "public"."social_accounts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "x_chat_org" ON "x_chat_access" USING btree ("organization_id","state");--> statement-breakpoint
CREATE INDEX "x_item_queue" ON "x_chat_items" USING btree ("status","due_at");--> statement-breakpoint
CREATE INDEX "x_item_expiry" ON "x_chat_items" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "x_sub_due" ON "x_subscriptions" USING btree ("due_at");--> statement-breakpoint
ALTER TABLE "credit_reservations" ADD CONSTRAINT "credit_reservation_state" CHECK ("credit_reservations"."status" in ('reserved','captured','released') and "credit_reservations"."operation" in ('publish','reply','x_receive','x_send'));
--> statement-breakpoint
-- Invalidate the period in the same commit, even if a workspace is restored before the next worker tick.
CREATE FUNCTION revoke_x_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'workspaces' THEN
    UPDATE x_chat_access SET state='off', period=gen_random_uuid(), updated_at=now() WHERE workspace_id=NEW.id;
    DELETE FROM x_subscription_refs WHERE workspace_id=NEW.id;
    DELETE FROM x_chat_items WHERE workspace_id=NEW.id AND status NOT IN ('sending','uncertain');
  ELSE
    UPDATE x_chat_access SET state='off', period=gen_random_uuid(), updated_at=now() WHERE account_id=NEW.id;
    DELETE FROM x_subscription_refs WHERE account_id=NEW.id AND (period IS NOT NULL OR NEW.status <> 'connected');
    DELETE FROM x_chat_items WHERE account_id=NEW.id AND status NOT IN ('sending','uncertain');
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER x_disconnect AFTER UPDATE OF generation, status, scopes ON social_accounts FOR EACH ROW
 WHEN (NEW.provider='x' AND (NEW.generation <> OLD.generation OR NEW.status <> 'connected'
   OR NOT (NEW.scopes @> ARRAY['dm.read','dm.write','tweet.read','users.read']))) EXECUTE FUNCTION revoke_x_chat();
--> statement-breakpoint
CREATE TRIGGER x_workspace_close AFTER UPDATE OF status ON workspaces FOR EACH ROW
 WHEN (NEW.status <> 'active') EXECUTE FUNCTION revoke_x_chat();