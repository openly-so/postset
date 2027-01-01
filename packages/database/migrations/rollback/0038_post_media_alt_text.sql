BEGIN;
ALTER TABLE "post_media" DROP CONSTRAINT "post_media_alt_text_length";
ALTER TABLE "post_media" DROP COLUMN "alt_text";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1798818928064;
COMMIT;
