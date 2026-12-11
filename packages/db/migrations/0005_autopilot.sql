CREATE TABLE "autopilot_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid,
	"job_id" uuid,
	"title" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autopilot_findings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"category" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"question_id" text DEFAULT '' NOT NULL,
	"detail" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autopilot_session_audits" (
	"tenant_id" uuid NOT NULL,
	"session_id" uuid PRIMARY KEY NOT NULL,
	"findings" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "survey_question_records" ADD COLUMN "min_value" double precision;--> statement-breakpoint
ALTER TABLE "survey_question_records" ADD COLUMN "max_value" double precision;--> statement-breakpoint
ALTER TABLE "autopilot_actions" ADD CONSTRAINT "autopilot_actions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_findings" ADD CONSTRAINT "autopilot_findings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_findings" ADD CONSTRAINT "autopilot_findings_project_id_ai_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."ai_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_findings" ADD CONSTRAINT "autopilot_findings_session_id_synthetic_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."synthetic_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_session_audits" ADD CONSTRAINT "autopilot_session_audits_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_session_audits" ADD CONSTRAINT "autopilot_session_audits_session_id_synthetic_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."synthetic_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "autopilot_actions_at" ON "autopilot_actions" USING btree ("tenant_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "autopilot_actions_job" ON "autopilot_actions" USING btree ("tenant_id","job_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "autopilot_findings_key" ON "autopilot_findings" USING btree ("tenant_id","session_id","kind","question_id");--> statement-breakpoint
CREATE INDEX "autopilot_findings_project" ON "autopilot_findings" USING btree ("tenant_id","project_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "autopilot_audits_tenant" ON "autopilot_session_audits" USING btree ("tenant_id","at" DESC NULLS LAST);--> statement-breakpoint
-- The built-in AI runs in a container next to the API; its address comes from server configuration, never a tenant.
ALTER TABLE "provider_configurations" DROP CONSTRAINT "provider_kind_known";--> statement-breakpoint
ALTER TABLE "provider_configurations" ADD CONSTRAINT "provider_kind_known" CHECK ("kind" IN ('fixture', 'anthropic', 'openai', 'gemini', 'openai_compatible', 'builtin'));--> statement-breakpoint
ALTER TABLE "provider_configurations" ADD CONSTRAINT "provider_builtin_no_address" CHECK ("kind" <> 'builtin' OR ("base_url" IS NULL AND "sealed_key" IS NULL));--> statement-breakpoint
ALTER TABLE "autopilot_findings" ADD CONSTRAINT "autopilot_category_known" CHECK ("category" IN ('logic', 'range', 'routing'));--> statement-breakpoint
-- The Autopilot's log is append-only for the app; audit markers and findings are written once.
GRANT SELECT, INSERT ON autopilot_actions, autopilot_session_audits, autopilot_findings TO si_app;--> statement-breakpoint
ALTER TABLE autopilot_actions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE autopilot_actions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON autopilot_actions USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());--> statement-breakpoint
ALTER TABLE autopilot_session_audits ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE autopilot_session_audits FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON autopilot_session_audits USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());--> statement-breakpoint
ALTER TABLE autopilot_findings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE autopilot_findings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON autopilot_findings USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
