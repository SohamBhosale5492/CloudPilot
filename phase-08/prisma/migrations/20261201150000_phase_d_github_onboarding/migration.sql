-- Phase D: Self-Service GitHub Repository Onboarding
-- Additive migration: preserves all existing tenants, users, organizations, projects,
-- installations, bindings, connect intents, scans, findings, remediations, and audit history.

ALTER TABLE "github_connect_intents"
  ADD COLUMN "status" VARCHAR(32) NOT NULL DEFAULT 'pending',
  ADD COLUMN "requested_at" TIMESTAMP(3);

ALTER TABLE "github_connect_intents"
  ADD CONSTRAINT "ck_github_connect_intents_status" CHECK (
    "status" IN ('pending', 'awaiting_github_approval', 'completed', 'cancelled')
  );

CREATE INDEX "idx_github_connect_intents_org_status"
  ON "github_connect_intents"("organization_id", "status", "expires_at");

ALTER TABLE "project_github_repositories"
  ADD COLUMN "selected_branch" VARCHAR(255),
  ADD COLUMN "default_branch" VARCHAR(255);

ALTER TABLE "project_github_repositories"
  ADD CONSTRAINT "ck_project_github_repositories_branches" CHECK (
    (
      "selected_branch" IS NULL OR (
        char_length("selected_branch") BETWEEN 1 AND 255
        AND "selected_branch" !~ '[[:cntrl:][:space:]~^:?*]'
        AND position('[' in "selected_branch") = 0
        AND position(']' in "selected_branch") = 0
        AND position(chr(92) in "selected_branch") = 0
        AND "selected_branch" NOT LIKE '%..%'
        AND "selected_branch" NOT LIKE '%@{%'
        AND "selected_branch" NOT LIKE '/%'
        AND "selected_branch" NOT LIKE '%/'
        AND "selected_branch" NOT LIKE '%//%'
        AND "selected_branch" NOT LIKE '.%'
        AND "selected_branch" NOT LIKE '%/.%'
        AND "selected_branch" NOT LIKE '%.lock'
        AND "selected_branch" <> '@'
      )
    )
    AND (
      "default_branch" IS NULL OR (
        char_length("default_branch") BETWEEN 1 AND 255
        AND "default_branch" !~ '[[:cntrl:][:space:]~^:?*]'
        AND position('[' in "default_branch") = 0
        AND position(']' in "default_branch") = 0
        AND position(chr(92) in "default_branch") = 0
        AND "default_branch" NOT LIKE '%..%'
        AND "default_branch" NOT LIKE '%@{%'
        AND "default_branch" NOT LIKE '/%'
        AND "default_branch" NOT LIKE '%/'
        AND "default_branch" NOT LIKE '%//%'
        AND "default_branch" NOT LIKE '.%'
        AND "default_branch" NOT LIKE '%/.%'
        AND "default_branch" NOT LIKE '%.lock'
        AND "default_branch" <> '@'
      )
    )
  );

-- Narrow SECURITY DEFINER helpers keep public.github_webhook_deliveries and
-- public.organization_github_installations UPDATE privileges restricted from cloudpilot_runtime.
CREATE FUNCTION public.cloudpilot_github_record_webhook_delivery(
  p_id uuid,
  p_delivery_id text,
  p_event_name text,
  p_action text,
  p_installation_id bigint,
  p_repository_id bigint,
  p_payload_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $cloudpilot$
DECLARE
  v_delivery_id text;
  v_event_name text;
  v_action text;
  v_org_id uuid;
  v_inserted_id uuid;
  v_existing_status text;
  v_existing_hash text;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'Webhook delivery row ID is required';
  END IF;
  v_delivery_id := btrim(coalesce(p_delivery_id, ''));
  v_event_name := btrim(coalesce(p_event_name, ''));
  v_action := nullif(btrim(coalesce(p_action, '')), '');
  IF char_length(v_delivery_id) = 0 OR char_length(v_delivery_id) > 128 THEN
    RAISE EXCEPTION 'Invalid GitHub webhook delivery ID';
  END IF;
  IF char_length(v_event_name) = 0 OR char_length(v_event_name) > 100 THEN
    RAISE EXCEPTION 'Invalid GitHub webhook event name';
  END IF;
  IF v_action IS NOT NULL AND char_length(v_action) > 100 THEN
    RAISE EXCEPTION 'Invalid GitHub webhook action';
  END IF;
  IF p_payload_hash IS NULL OR p_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid GitHub webhook payload hash';
  END IF;
  IF p_installation_id IS NOT NULL AND p_installation_id <= 0 THEN
    RAISE EXCEPTION 'Invalid GitHub installation ID';
  END IF;
  IF p_repository_id IS NOT NULL AND p_repository_id <= 0 THEN
    RAISE EXCEPTION 'Invalid GitHub repository ID';
  END IF;

  IF p_installation_id IS NOT NULL THEN
    SELECT i."organization_id" INTO v_org_id
    FROM public.organization_github_installations AS i
    WHERE i."github_installation_id" = p_installation_id
    ORDER BY i."created_at" DESC
    LIMIT 1;
  END IF;

  INSERT INTO public.github_webhook_deliveries (
    "id", "github_delivery_id", "event_name", "action",
    "github_installation_id", "github_repository_id", "organization_id",
    "payload_hash", "status", "attempt_count"
  ) VALUES (
    p_id, v_delivery_id, v_event_name, v_action,
    p_installation_id, p_repository_id, v_org_id,
    p_payload_hash, 'processing', 1
  )
  ON CONFLICT ("github_delivery_id") DO NOTHING
  RETURNING "id" INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    RETURN 'inserted';
  END IF;

  SELECT d."status", d."payload_hash" INTO v_existing_status, v_existing_hash
  FROM public.github_webhook_deliveries AS d
  WHERE d."github_delivery_id" = v_delivery_id
  FOR UPDATE;

  IF v_existing_hash <> p_payload_hash THEN
    RETURN 'conflict';
  END IF;
  IF v_existing_status = 'failed' THEN
    UPDATE public.github_webhook_deliveries
    SET "status" = 'processing',
        "attempt_count" = "attempt_count" + 1,
        "safe_error_code" = NULL,
        "organization_id" = coalesce("organization_id", v_org_id)
    WHERE "github_delivery_id" = v_delivery_id;
    RETURN 'retry';
  END IF;

  RETURN 'duplicate';
END;
$cloudpilot$;

CREATE FUNCTION public.cloudpilot_github_finalize_webhook_delivery(
  p_delivery_id text,
  p_status text,
  p_safe_error_code text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $cloudpilot$
DECLARE
  v_delivery_id text;
  v_error_code text;
BEGIN
  v_delivery_id := btrim(coalesce(p_delivery_id, ''));
  IF char_length(v_delivery_id) = 0 OR char_length(v_delivery_id) > 128 THEN
    RAISE EXCEPTION 'Invalid GitHub webhook delivery ID';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('processed', 'ignored', 'failed') THEN
    RAISE EXCEPTION 'Invalid webhook finalization status';
  END IF;
  v_error_code := nullif(btrim(coalesce(p_safe_error_code, '')), '');
  IF v_error_code IS NOT NULL AND v_error_code !~ '^[a-z][a-z0-9_]{0,63}$' THEN
    RAISE EXCEPTION 'Invalid webhook error code';
  END IF;

  IF p_status IN ('processed', 'ignored') THEN
    UPDATE public.github_webhook_deliveries
    SET "status" = p_status,
        "processed_at" = CURRENT_TIMESTAMP,
        "safe_error_code" = v_error_code
    WHERE "github_delivery_id" = v_delivery_id;
  ELSE
    UPDATE public.github_webhook_deliveries
    SET "status" = 'failed',
        "processed_at" = NULL,
        "safe_error_code" = v_error_code
    WHERE "github_delivery_id" = v_delivery_id;
  END IF;
END;
$cloudpilot$;

CREATE FUNCTION public.cloudpilot_github_sync_installation_status(
  p_github_installation_id bigint,
  p_status text,
  p_audit_action text,
  p_actor_system_id text,
  p_metadata jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $cloudpilot$
DECLARE
  v_row record;
  v_count integer := 0;
  v_audit_action text;
  v_actor_id text;
  v_meta jsonb;
BEGIN
  IF p_github_installation_id IS NULL OR p_github_installation_id <= 0 THEN
    RAISE EXCEPTION 'Invalid GitHub installation ID';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('active', 'suspended', 'revoked') THEN
    RAISE EXCEPTION 'Invalid installation status transition';
  END IF;
  v_audit_action := btrim(coalesce(p_audit_action, ''));
  IF char_length(v_audit_action) = 0 OR char_length(v_audit_action) > 128 THEN
    RAISE EXCEPTION 'Invalid installation audit action';
  END IF;
  v_actor_id := btrim(coalesce(p_actor_system_id, ''));
  IF v_actor_id !~ '^[a-z][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'Invalid system actor ID';
  END IF;
  v_meta := coalesce(p_metadata, '{}'::jsonb);
  IF pg_catalog.jsonb_typeof(v_meta) <> 'object' THEN
    RAISE EXCEPTION 'Audit metadata must be a JSON object';
  END IF;

  FOR v_row IN
    SELECT i."id", i."organization_id", i."status"
    FROM public.organization_github_installations AS i
    WHERE i."github_installation_id" = p_github_installation_id
      AND (
        (p_status = 'active' AND i."status" = 'suspended')
        OR (p_status = 'suspended' AND i."status" = 'active')
        OR (p_status = 'revoked' AND i."status" IN ('active', 'suspended'))
      )
    FOR UPDATE OF i
  LOOP
    IF p_status = 'revoked' THEN
      UPDATE public.organization_github_installations
      SET "status" = 'revoked',
          "disconnected_at" = CURRENT_TIMESTAMP,
          "updated_at" = CURRENT_TIMESTAMP
      WHERE "id" = v_row."id";

      UPDATE public.project_github_repositories
      SET "status" = 'revoked',
          "disconnected_at" = CURRENT_TIMESTAMP,
          "updated_at" = CURRENT_TIMESTAMP
      WHERE "organization_id" = v_row."organization_id"
        AND "installation_record_id" = v_row."id"
        AND "status" = 'active';
    ELSE
      UPDATE public.organization_github_installations
      SET "status" = p_status,
          "disconnected_at" = NULL,
          "updated_at" = CURRENT_TIMESTAMP
      WHERE "id" = v_row."id";
    END IF;

    INSERT INTO public.organization_audit_events (
      "id", "organization_id", "tenant_id", "project_id", "adoption_id",
      "actor_type", "actor_user_id", "system_actor_id",
      "action", "target_type", "target_id", "metadata"
    ) VALUES (
      pg_catalog.gen_random_uuid(),
      v_row."organization_id",
      NULL,
      NULL,
      NULL,
      'system',
      NULL,
      v_actor_id,
      v_audit_action,
      'github_installation',
      v_row."id"::text,
      v_meta || pg_catalog.jsonb_build_object(
        'githubInstallationId', p_github_installation_id::text,
        'previousStatus', v_row."status",
        'nextStatus', p_status
      )
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$cloudpilot$;

CREATE FUNCTION public.cloudpilot_github_revoke_installation_repositories(
  p_github_installation_id bigint,
  p_repository_ids bigint[],
  p_actor_system_id text,
  p_metadata jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $cloudpilot$
DECLARE
  v_row record;
  v_count integer := 0;
  v_actor_id text;
  v_meta jsonb;
BEGIN
  IF p_github_installation_id IS NULL OR p_github_installation_id <= 0 THEN
    RAISE EXCEPTION 'Invalid GitHub installation ID';
  END IF;
  IF p_repository_ids IS NULL OR pg_catalog.array_length(p_repository_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_repository_ids) AS rid WHERE rid IS NULL OR rid <= 0) THEN
    RAISE EXCEPTION 'Invalid GitHub repository ID list';
  END IF;
  v_actor_id := btrim(coalesce(p_actor_system_id, ''));
  IF v_actor_id !~ '^[a-z][a-z0-9_.:-]{0,63}$' THEN
    RAISE EXCEPTION 'Invalid system actor ID';
  END IF;
  v_meta := coalesce(p_metadata, '{}'::jsonb);
  IF pg_catalog.jsonb_typeof(v_meta) <> 'object' THEN
    RAISE EXCEPTION 'Audit metadata must be a JSON object';
  END IF;

  FOR v_row IN
    SELECT r."id", r."tenant_id", r."organization_id", r."project_id", r."github_repository_id", r."owner_login", r."repository_name"
    FROM public.project_github_repositories AS r
    JOIN public.organization_github_installations AS i
      ON i."id" = r."installation_record_id" AND i."organization_id" = r."organization_id"
    WHERE i."github_installation_id" = p_github_installation_id
      AND i."status" IN ('active', 'suspended')
      AND r."status" = 'active'
      AND r."github_repository_id" = ANY(p_repository_ids)
    FOR UPDATE OF r
  LOOP
    UPDATE public.project_github_repositories
    SET "status" = 'revoked',
        "disconnected_at" = CURRENT_TIMESTAMP,
        "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = v_row."id";

    INSERT INTO public.organization_audit_events (
      "id", "organization_id", "tenant_id", "project_id", "adoption_id",
      "actor_type", "actor_user_id", "system_actor_id",
      "action", "target_type", "target_id", "metadata"
    ) VALUES (
      pg_catalog.gen_random_uuid(),
      v_row."organization_id",
      v_row."tenant_id",
      v_row."project_id",
      NULL,
      'system',
      NULL,
      v_actor_id,
      'GITHUB_REPOSITORY_ACCESS_REVOKED',
      'project_github_repository',
      v_row."id"::text,
      v_meta || pg_catalog.jsonb_build_object(
        'githubInstallationId', p_github_installation_id::text,
        'githubRepositoryId', v_row."github_repository_id"::text,
        'repository', v_row."owner_login" || '/' || v_row."repository_name"
      )
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$cloudpilot$;

REVOKE ALL ON FUNCTION public.cloudpilot_github_record_webhook_delivery(uuid, text, text, text, bigint, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cloudpilot_github_finalize_webhook_delivery(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cloudpilot_github_sync_installation_status(bigint, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cloudpilot_github_revoke_installation_repositories(bigint, bigint[], text, jsonb) FROM PUBLIC;
