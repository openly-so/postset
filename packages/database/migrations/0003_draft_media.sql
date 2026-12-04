CREATE TABLE "post_media" (
	"post_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"media_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "post_media_post_id_media_id_unique" UNIQUE("post_id","media_id"),
	CONSTRAINT "post_media_post_id_position_unique" UNIQUE("post_id","position")
);
--> statement-breakpoint
ALTER TABLE "post_media" ADD CONSTRAINT "post_media_post_org_fk" FOREIGN KEY ("post_id","workspace_id","organization_id") REFERENCES "public"."posts"("id","workspace_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_media" ADD CONSTRAINT "post_media_asset_org_fk" FOREIGN KEY ("media_id","workspace_id","organization_id") REFERENCES "public"."media_assets"("id","workspace_id","organization_id") ON DELETE no action ON UPDATE no action;