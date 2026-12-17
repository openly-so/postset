CREATE TABLE "api_idempotency_requests" (
	"organization_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"operation" text NOT NULL,
	"key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_idempotency_requests_organization_id_user_id_operation_key_unique" UNIQUE("organization_id","user_id","operation","key")
);
--> statement-breakpoint
ALTER TABLE "api_idempotency_requests" ADD CONSTRAINT "idempotency_member_org_fk" FOREIGN KEY ("user_id","organization_id") REFERENCES "public"."organization_memberships"("user_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idempotency_created" ON "api_idempotency_requests" USING btree ("created_at");