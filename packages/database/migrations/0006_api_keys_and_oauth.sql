CREATE TABLE "access_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"digest" text,
	"client_id" text,
	"redirect_uri" text,
	"scopes" text[] NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_credentials_digest_unique" UNIQUE("digest"),
	CONSTRAINT "access_credentials_id_organization_id_unique" UNIQUE("id","organization_id"),
	CONSTRAINT "access_credentials_organization_id_client_id_unique" UNIQUE("organization_id","client_id"),
	CONSTRAINT "access_credential_kind" CHECK (("access_credentials"."kind" = 'api_key' and "access_credentials"."digest" is not null and "access_credentials"."client_id" is null and "access_credentials"."redirect_uri" is null) or ("access_credentials"."kind" = 'agent' and "access_credentials"."digest" is null and "access_credentials"."client_id" is not null and "access_credentials"."redirect_uri" is not null))
);
--> statement-breakpoint
CREATE TABLE "access_workspace_grants" (
	"credential_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"role" text NOT NULL,
	"account_scope" uuid[],
	"can_self_approve" boolean DEFAULT false NOT NULL,
	CONSTRAINT "access_workspace_grants_credential_id_workspace_id_unique" UNIQUE("credential_id","workspace_id"),
	CONSTRAINT "access_grant_role" CHECK ("access_workspace_grants"."role" in ('viewer','editor','supervisor') and (not "access_workspace_grants"."can_self_approve" or "access_workspace_grants"."role" = 'editor'))
);
--> statement-breakpoint
CREATE TABLE "oauth_codes" (
	"digest" text PRIMARY KEY NOT NULL,
	"credential_id" uuid NOT NULL,
	"authorizer_id" text NOT NULL,
	"scopes" text[] NOT NULL,
	"redirect_uri" text NOT NULL,
	"resource" text NOT NULL,
	"challenge" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_token_families" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credential_id" uuid NOT NULL,
	"authorizer_id" text NOT NULL,
	"resource" text NOT NULL,
	"scopes" text[] NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "oauth_interactions" (
	"digest" text PRIMARY KEY NOT NULL,
	"credential_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"state" text,
	"scopes" text[] NOT NULL,
	"redirect_uri" text NOT NULL,
	"resource" text NOT NULL,
	"challenge" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_tokens" (
	"digest" text PRIMARY KEY NOT NULL,
	"family_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "credential_id" uuid;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "submitted_credential_id" uuid;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "submitted_family_id" uuid;--> statement-breakpoint
ALTER TABLE "access_credentials" ADD CONSTRAINT "access_credential_owner_org_fk" FOREIGN KEY ("owner_id","organization_id") REFERENCES "public"."organization_memberships"("user_id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_workspace_grants" ADD CONSTRAINT "access_grant_credential_org_fk" FOREIGN KEY ("credential_id","organization_id") REFERENCES "public"."access_credentials"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_workspace_grants" ADD CONSTRAINT "access_grant_workspace_org_fk" FOREIGN KEY ("workspace_id","organization_id") REFERENCES "public"."workspaces"("id","organization_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_codes" ADD CONSTRAINT "oauth_codes_credential_id_access_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."access_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_codes" ADD CONSTRAINT "oauth_codes_authorizer_id_auth_users_id_fk" FOREIGN KEY ("authorizer_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_token_families" ADD CONSTRAINT "oauth_token_families_credential_id_access_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."access_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_token_families" ADD CONSTRAINT "oauth_token_families_authorizer_id_auth_users_id_fk" FOREIGN KEY ("authorizer_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_interactions" ADD CONSTRAINT "oauth_interactions_credential_id_access_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."access_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_interactions" ADD CONSTRAINT "oauth_interactions_user_id_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD CONSTRAINT "oauth_tokens_family_id_oauth_token_families_id_fk" FOREIGN KEY ("family_id") REFERENCES "public"."oauth_token_families"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_codes_expiry" ON "oauth_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_families_credential" ON "oauth_token_families" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "oauth_interaction_expiry" ON "oauth_interactions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_token_family" ON "oauth_tokens" USING btree ("family_id");--> statement-breakpoint
CREATE INDEX "oauth_token_expiry" ON "oauth_tokens" USING btree ("expires_at");