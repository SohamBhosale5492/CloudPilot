-- Replace tenant-wide project name uniqueness with organization-scoped uniqueness
-- so independent organizations sharing an external IdP tenant_id do not collide,
-- while preserving legacy unadopted tenant name uniqueness and all existing records.
DROP INDEX IF EXISTS "projects_tenant_id_name_key";

CREATE UNIQUE INDEX "uq_projects_org_name"
  ON "projects"("organization_id", "name")
  WHERE "organization_id" IS NOT NULL;

CREATE UNIQUE INDEX "uq_projects_legacy_tenant_name"
  ON "projects"("tenant_id", "name")
  WHERE "organization_id" IS NULL;

CREATE INDEX "idx_projects_org_archived_created"
  ON "projects"("organization_id", "archived_at", "created_at" DESC);
