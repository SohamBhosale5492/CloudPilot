-- Phase E: Intelligent Architecture & Observability Discovery Persistence
-- Additive migration: stores latest structured discovery snapshot per project without modifying existing data.

CREATE TABLE "project_discovery_snapshots" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "organization_id" UUID NOT NULL,
  "project_id" TEXT NOT NULL,
  "repository_binding_id" UUID NOT NULL,
  "github_repository_id" BIGINT NOT NULL,
  "owner_login" VARCHAR(100) NOT NULL,
  "repository_name" VARCHAR(100) NOT NULL,
  "repository_private" BOOLEAN NOT NULL DEFAULT false,
  "selected_branch" VARCHAR(255) NOT NULL,
  "default_branch" VARCHAR(255) NOT NULL,
  "commit_sha" CHAR(40) NOT NULL,
  "engine_version" VARCHAR(64) NOT NULL,
  "analysis_status" VARCHAR(32) NOT NULL,
  "source_digest" CHAR(64) NOT NULL,
  "snapshot_json" JSONB NOT NULL,
  "discovered_by_identity_user_id" UUID,
  "discovered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "project_discovery_snapshots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "uq_project_discovery_snapshots_project" UNIQUE ("tenant_id", "organization_id", "project_id"),
  CONSTRAINT "ck_project_discovery_snapshots_sha" CHECK ("commit_sha" ~ '^[0-9a-f]{40}$'),
  CONSTRAINT "ck_project_discovery_snapshots_digest" CHECK ("source_digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ck_project_discovery_snapshots_status" CHECK ("analysis_status" IN ('success', 'partial', 'unsupported', 'invalid')),
  CONSTRAINT "ck_project_discovery_snapshots_json" CHECK (jsonb_typeof("snapshot_json") = 'object'),
  CONSTRAINT "project_discovery_snapshots_project_fkey"
    FOREIGN KEY ("tenant_id", "organization_id", "project_id")
    REFERENCES "projects"("tenant_id", "organization_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "project_discovery_snapshots_org_fkey"
    FOREIGN KEY ("organization_id")
    REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "project_discovery_snapshots_binding_fkey"
    FOREIGN KEY ("tenant_id", "organization_id", "project_id", "repository_binding_id", "github_repository_id")
    REFERENCES "project_github_repositories"("tenant_id", "organization_id", "project_id", "id", "github_repository_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "project_discovery_snapshots_actor_fkey"
    FOREIGN KEY ("discovered_by_identity_user_id")
    REFERENCES "identity_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "idx_project_discovery_snapshots_org_time"
  ON "project_discovery_snapshots"("organization_id", "discovered_at" DESC);

CREATE INDEX "idx_project_discovery_snapshots_binding"
  ON "project_discovery_snapshots"("repository_binding_id");
