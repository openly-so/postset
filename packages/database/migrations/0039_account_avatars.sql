CREATE TABLE "social_account_avatars" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"image" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "social_account_avatar_size" CHECK (char_length("social_account_avatars"."image") <= 410000)
);
--> statement-breakpoint
ALTER TABLE "social_account_avatars" ADD CONSTRAINT "social_account_avatars_account_id_social_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."social_accounts"("id") ON DELETE cascade ON UPDATE no action;