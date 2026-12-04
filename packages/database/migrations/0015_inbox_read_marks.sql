CREATE TABLE "inbox_read_marks" (
	"thread_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_read_marks_thread_id_user_id_unique" UNIQUE("thread_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "inbox_read_marks" ADD CONSTRAINT "inbox_read_marks_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_read_marks" ADD CONSTRAINT "inbox_read_marks_user_id_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_users"("id") ON DELETE cascade ON UPDATE no action;