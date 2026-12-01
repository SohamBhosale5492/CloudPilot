-- Distinguish executed telemetry scans from organization-scoped adoption copies.
-- Existing rows remain NULL because their origin cannot be safely inferred.
ALTER TABLE "scans"
  ADD COLUMN "record_origin" TEXT,
  ADD COLUMN "source_scan_id" UUID;

ALTER TABLE "scans"
  ADD CONSTRAINT "ck_scans_record_origin"
  CHECK ((
    ("record_origin" IS NULL AND "source_scan_id" IS NULL) OR
    ("record_origin" = 'execution' AND "source_scan_id" IS NULL) OR
    ("record_origin" = 'organization_adoption' AND "source_scan_id" IS NOT NULL)
  ) IS TRUE);
