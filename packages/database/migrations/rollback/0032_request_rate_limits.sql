BEGIN;
DROP TABLE "request_rate_limits";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797531312577;
COMMIT;
