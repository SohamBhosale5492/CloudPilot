-- Additive lifecycle archival timestamps for projects and remediations.
-- Existing records remain NULL (active) without modifying historical evidence.
ALTER TABLE "projects"
  ADD COLUMN "archived_at" TIMESTAMP(3);

ALTER TABLE "remediations"
  ADD COLUMN "archived_at" TIMESTAMP(3);

CREATE INDEX "idx_projects_tenant_archived_created"
  ON "projects"("tenant_id", "archived_at", "created_at" DESC);

CREATE INDEX "idx_remediations_project_archived_created"
  ON "remediations"("tenant_id", "project_id", "archived_at", "created_at" DESC);
