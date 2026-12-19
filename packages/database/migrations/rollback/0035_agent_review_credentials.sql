BEGIN;
ALTER TABLE "post_approvals" DROP CONSTRAINT "post_approvals_credential_id_access_credentials_id_fk";
ALTER TABLE "post_approvals" DROP COLUMN "credential_id";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797644127388;
COMMIT;
