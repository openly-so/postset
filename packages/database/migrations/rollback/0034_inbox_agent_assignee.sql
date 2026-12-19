BEGIN;
ALTER TABLE "inbox_threads" DROP CONSTRAINT "inbox_thread_single_assignee";
ALTER TABLE "inbox_threads" DROP CONSTRAINT "inbox_threads_assigned_agent_id_access_credentials_id_fk";
ALTER TABLE "inbox_threads" DROP COLUMN "assigned_agent_id";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797642438280;
COMMIT;
