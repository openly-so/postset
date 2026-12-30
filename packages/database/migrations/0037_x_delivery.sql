ALTER TABLE "x_chat_items" ADD COLUMN "acceptance" text;--> statement-breakpoint
ALTER TABLE "x_chat_items" ADD COLUMN "tag" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_items" ADD COLUMN "claim" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_items" ADD COLUMN "targets" text[];--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "period" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "actor" text;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "request_digest" text;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "echo_digest" text;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "tag" uuid;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "application" text;--> statement-breakpoint
ALTER TABLE "x_chat_operations" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "x_subscriptions" ADD COLUMN "lease" uuid;--> statement-breakpoint
ALTER TABLE "x_subscriptions" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "x_send_request" ON "x_chat_operations" USING btree ("organization_id","message_id") WHERE "x_chat_operations"."operation" = 'x_send';--> statement-breakpoint
CREATE INDEX "x_send_echo" ON "x_chat_operations" USING btree ("tag","echo_digest");--> statement-breakpoint
CREATE INDEX "x_send_pending" ON "x_chat_operations" USING btree ("account_id","status");
--> statement-breakpoint
UPDATE x_chat_operations o SET workspace_id=i.workspace_id, account_id=i.account_id, period=i.period,
 status=CASE WHEN i.status='sending' THEN 'uncertain' ELSE i.status END
 FROM x_chat_items i WHERE o.operation='x_send' AND o.id=i.id;
--> statement-breakpoint
CREATE FUNCTION x_drop_reference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM x_subscriptions WHERE id=OLD.subscription_id FOR UPDATE;
  UPDATE x_subscriptions SET desired=false, version=version+1, due_at=now(), pending_at=now(), attempts=0
    WHERE id=OLD.subscription_id AND desired
      AND NOT EXISTS (SELECT FROM x_subscription_refs WHERE subscription_id=OLD.subscription_id);
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER x_last_reference AFTER DELETE ON x_subscription_refs FOR EACH ROW EXECUTE FUNCTION x_drop_reference();
--> statement-breakpoint
CREATE FUNCTION x_invalidate_period() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM x_subscription_refs WHERE account_id=OLD.account_id AND period=OLD.period;
  DELETE FROM x_chat_items WHERE account_id=OLD.account_id AND period=OLD.period AND
    (NEW.state='off' OR NEW.period<>OLD.period OR status='pending' AND claim IS NULL);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER x_period_end AFTER UPDATE ON x_chat_access FOR EACH ROW
 WHEN (OLD.period<>NEW.period OR (OLD.state='active' AND NEW.state<>'active')) EXECUTE FUNCTION x_invalidate_period();
--> statement-breakpoint
CREATE FUNCTION x_invalidate_public() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM x_subscription_refs WHERE account_id=NEW.id AND period IS NULL;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER x_public_end AFTER UPDATE OF inbox_enabled,scopes ON social_accounts FOR EACH ROW
 WHEN (NEW.provider='x' AND (NOT NEW.inbox_enabled OR NOT ('tweet.read'=ANY(NEW.scopes)))) EXECUTE FUNCTION x_invalidate_public();
--> statement-breakpoint
CREATE FUNCTION x_suspend_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE x_chat_access SET state='off',period=gen_random_uuid(),updated_at=now() WHERE organization_id=NEW.id;
  DELETE FROM x_subscription_refs WHERE organization_id=NEW.id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER x_org_end AFTER UPDATE OF status ON organizations FOR EACH ROW
 WHEN (NEW.status<>'active') EXECUTE FUNCTION x_suspend_org();