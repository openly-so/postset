BEGIN;
LOCK TABLE x_subscriptions, x_chat_access, x_chat_items, credit_reservations IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT FROM x_subscriptions WHERE desired OR observed <> 'absent') OR
     EXISTS (SELECT FROM x_chat_access WHERE state IN ('active', 'pending')) OR
     EXISTS (SELECT FROM credit_reservations WHERE operation IN ('x_receive','x_send') AND status = 'reserved') OR
     EXISTS (SELECT FROM x_chat_items WHERE status IN ('sending','uncertain')) THEN
    RAISE EXCEPTION 'Disable X Inbox, verify cancellation and resolve pending sends before rollback';
  END IF;
END $$;
DELETE FROM social_oauth_attempts WHERE chat IS NOT NULL;
ALTER TABLE social_oauth_attempts DROP COLUMN chat;
DROP TRIGGER x_disconnect ON social_accounts;
DROP TRIGGER x_workspace_close ON workspaces;
DROP FUNCTION revoke_x_chat();
DROP TABLE x_subscription_refs, x_subscriptions, x_chat_items, x_chat_access, x_chat_operations;
-- Keep settled DM history intact; the old writer cannot create new DM reservations.
ALTER TABLE credit_reservations DROP CONSTRAINT credit_reservation_state;
ALTER TABLE credit_reservations ADD CONSTRAINT credit_reservation_state CHECK
  (status IN ('reserved','captured','released') AND (operation IN ('publish','reply') OR
    (operation IN ('x_receive','x_send') AND status <> 'reserved')));
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798606360850;
COMMIT;
