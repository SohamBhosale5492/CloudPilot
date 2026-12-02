-- Phase F: Guided Runtime Connection, Private Connector, and Runtime Setup Persistence
-- Additive migration: creates project_runtime_setups, runtime_connectors, and runtime_connector_jobs.

CREATE TABLE "project_runtime_setups" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "organization_id" UUID NOT NULL,
  "project_id" TEXT NOT NULL,
  "deployment_environment" VARCHAR(32) NOT NULL,
  "connection_mode" VARCHAR(24) NOT NULL,
  "monitoring_status" VARCHAR(32) NOT NULL,
  "last_connection_tests_json" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "updated_by_identity_user_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "project_runtime_setups_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "uq_project_runtime_setups_project" UNIQUE ("tenant_id", "organization_id", "project_id"),
  CONSTRAINT "ck_project_runtime_setups_env" CHECK ("deployment_environment" IN (
    'local_computer', 'docker', 'kubernetes', 'aws', 'gcp', 'azure', 'other_cloud', 'private_vm', 'not_deployed'
  )),
  CONSTRAINT "ck_project_runtime_setups_mode" CHECK ("connection_mode" IN ('direct', 'connector')),
  CONSTRAINT "ck_project_runtime_setups_monitoring" CHECK ("monitoring_status" IN ('has_monitoring', 'needs_monitoring')),
  CONSTRAINT "ck_project_runtime_setups_tests_json" CHECK (jsonb_typeof("last_connection_tests_json") = 'object'),
  CONSTRAINT "project_runtime_setups_project_fkey"
    FOREIGN KEY ("tenant_id", "organization_id", "project_id")
    REFERENCES "projects"("tenant_id", "organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "project_runtime_setups_org_fkey"
    FOREIGN KEY ("organization_id")
    REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "project_runtime_setups_actor_fkey"
    FOREIGN KEY ("updated_by_identity_user_id")
    REFERENCES "identity_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "runtime_connectors" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "organization_id" UUID NOT NULL,
  "project_id" TEXT NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "environment" VARCHAR(32) NOT NULL,
  "status" VARCHAR(32) NOT NULL,
  "credential_hash" CHAR(64),
  "credential_prefix" VARCHAR(16),
  "enrollment_token_hash" CHAR(64),
  "enrollment_expires_at" TIMESTAMP(3),
  "approved_targets_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "last_seen_at" TIMESTAMP(3),
  "connector_version" VARCHAR(64),
  "revoked_at" TIMESTAMP(3),
  "created_by_identity_user_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "runtime_connectors_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "uq_runtime_connectors_cred_hash" UNIQUE ("credential_hash"),
  CONSTRAINT "uq_runtime_connectors_enroll_hash" UNIQUE ("enrollment_token_hash"),
  CONSTRAINT "ck_runtime_connectors_status" CHECK ("status" IN ('pending_enrollment', 'active', 'revoked')),
  CONSTRAINT "ck_runtime_connectors_targets_json" CHECK (jsonb_typeof("approved_targets_json") = 'array'),
  CONSTRAINT "runtime_connectors_project_fkey"
    FOREIGN KEY ("tenant_id", "organization_id", "project_id")
    REFERENCES "projects"("tenant_id", "organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "runtime_connectors_org_fkey"
    FOREIGN KEY ("organization_id")
    REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "runtime_connectors_actor_fkey"
    FOREIGN KEY ("created_by_identity_user_id")
    REFERENCES "identity_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "idx_runtime_connectors_project" ON "runtime_connectors"("tenant_id", "organization_id", "project_id", "status");

CREATE TABLE "runtime_connector_jobs" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "organization_id" UUID NOT NULL,
  "project_id" TEXT NOT NULL,
  "connector_id" UUID NOT NULL,
  "scan_id" TEXT,
  "operation_type" VARCHAR(32) NOT NULL,
  "request_payload_json" JSONB NOT NULL,
  "status" VARCHAR(24) NOT NULL,
  "lease_token" UUID,
  "lease_expires_at" TIMESTAMP(3),
  "expires_at" TIMESTAMP(3) NOT NULL,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 2,
  "result_status" VARCHAR(24),
  "result_payload_json" JSONB,
  "submitted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "runtime_connector_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ck_runtime_connector_jobs_op" CHECK ("operation_type" IN (
    'health_check', 'prometheus_query', 'prometheus_rules', 'loki_query', 'jaeger_query'
  )),
  CONSTRAINT "ck_runtime_connector_jobs_status" CHECK ("status" IN (
    'pending', 'leased', 'completed', 'failed', 'expired'
  )),
  CONSTRAINT "ck_runtime_connector_jobs_req_json" CHECK (jsonb_typeof("request_payload_json") = 'object'),
  CONSTRAINT "ck_runtime_connector_jobs_result_status" CHECK (
    "result_status" IS NULL OR "result_status" IN ('ok', 'error', 'policy_blocked')
  ),
  CONSTRAINT "runtime_connector_jobs_connector_fkey"
    FOREIGN KEY ("connector_id")
    REFERENCES "runtime_connectors"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "runtime_connector_jobs_project_fkey"
    FOREIGN KEY ("tenant_id", "organization_id", "project_id")
    REFERENCES "projects"("tenant_id", "organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "idx_runtime_connector_jobs_poll" ON "runtime_connector_jobs"("connector_id", "status", "expires_at");
CREATE INDEX "idx_runtime_connector_jobs_scan" ON "runtime_connector_jobs"("scan_id");
