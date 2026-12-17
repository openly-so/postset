CREATE TABLE "credit_reservations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"subject_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"provider" text NOT NULL,
	"policy_version" text NOT NULL,
	"cost" integer NOT NULL,
	"allocations" jsonb NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "credit_reservation_cost" CHECK ("credit_reservations"."cost" between 1 and 10000),
	CONSTRAINT "credit_reservation_state" CHECK ("credit_reservations"."status" in ('reserved','captured','released') and "credit_reservations"."operation" in ('publish','reply'))
);
--> statement-breakpoint
ALTER TABLE "credit_reservations" ADD CONSTRAINT "credit_reservations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_reservation_subject" ON "credit_reservations" USING btree ("organization_id","subject_id","operation");