BEGIN;
LOCK TABLE x_chat_operations, x_chat_items, x_subscriptions IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM x_chat_operations WHERE status IN ('preparing','sending','uncertain'))
    OR EXISTS (SELECT FROM x_subscriptions WHERE desired OR observed <> 'absent')
    OR EXISTS (SELECT FROM x_chat_access WHERE state <> 'off') THEN
   RAISE EXCEPTION 'Disable X, verify subscription removal and settle pending replies before rollback';
 END IF;
END $$;
DROP TRIGGER x_last_reference ON x_subscription_refs;
DROP TRIGGER x_period_end ON x_chat_access;
DROP TRIGGER x_public_end ON social_accounts;
DROP TRIGGER x_org_end ON organizations;
DROP FUNCTION x_drop_reference(), x_invalidate_period(), x_invalidate_public(), x_suspend_org();
DROP INDEX x_send_request, x_send_echo, x_send_pending;
DELETE FROM x_chat_items WHERE status='change';
ALTER TABLE x_chat_items DROP COLUMN acceptance, DROP COLUMN tag, DROP COLUMN claim, DROP COLUMN targets;
ALTER TABLE x_subscriptions DROP COLUMN lease, DROP COLUMN lease_until;
ALTER TABLE x_chat_operations DROP COLUMN workspace_id, DROP COLUMN account_id, DROP COLUMN period,
 DROP COLUMN actor, DROP COLUMN request_digest, DROP COLUMN echo_digest, DROP COLUMN tag, DROP COLUMN application, DROP COLUMN status;
DELETE FROM drizzle.__drizzle_migrations WHERE created_at=1798608565695;
COMMIT;
