CREATE TABLE "media_variants" (
	"asset_id" uuid NOT NULL,
	"specification" text NOT NULL,
	"object_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_variants_asset_id_specification_unique" UNIQUE("asset_id","specification"),
	CONSTRAINT "variant_size" CHECK ("media_variants"."size_bytes" is null or "media_variants"."size_bytes" between 1 and 26214400),
	CONSTRAINT "variant_key" CHECK ("media_variants"."object_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "media_variants" ADD CONSTRAINT "media_variants_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE cascade ON UPDATE no action;