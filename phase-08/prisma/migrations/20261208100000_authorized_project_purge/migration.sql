-- Scoped, authorized project purge mechanism.
-- Preserves append-only protection on remediation_execution_events for all normal operations
-- and permits deletion only within the transaction-local context of cloudpilot_purge_project().

CREATE OR REPLACE FUNCTION prevent_remediation_execution_event_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('cloudpilot.project_purge_active', true) = 'on'
     AND current_setting('cloudpilot.project_purge_project_id', true) = OLD.project_id
     AND current_setting('cloudpilot.project_purge_tenant_id', true) = OLD.tenant_id THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'remediation execution events are append-only';
END;
$$;

CREATE OR REPLACE FUNCTION prevent_remediation_execution_artifact_replacement()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP NOT IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'unsupported remediation execution artifact operation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD."execution_artifact" IS NOT NULL THEN
      IF current_setting('cloudpilot.project_purge_active', true) = 'on'
         AND current_setting('cloudpilot.project_purge_project_id', true) = OLD."project_id"
         AND current_setting('cloudpilot.project_purge_tenant_id', true) = OLD."tenant_id" THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'remediation execution artifact is immutable';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD."execution_artifact" IS NOT NULL AND
     (NEW."execution_artifact" IS DISTINCT FROM OLD."execution_artifact" OR
      NEW."execution_artifact_hash" IS DISTINCT FROM OLD."execution_artifact_hash") THEN
    RAISE EXCEPTION 'remediation execution artifact is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.cloudpilot_purge_project(
  p_tenant_id text,
  p_project_id text,
  p_actor_identity_user_id uuid,
  p_actor_subject text,
  p_confirm_project_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org_id uuid;
  v_project_name text;
  v_role text;
  v_counts jsonb;
  v_scans bigint;
  v_findings bigint;
  v_remediations bigint;
  v_executions bigint;
  v_exec_events bigint;
  v_bindings bigint;
  v_snapshots bigint;
  v_setups bigint;
  v_connectors bigint;
  v_adoptions bigint;
BEGIN
  IF p_tenant_id IS NULL OR length(trim(p_tenant_id)) = 0 OR p_project_id IS NULL OR length(trim(p_project_id)) = 0 THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT organization_id, name
    INTO v_org_id, v_project_name
  FROM public.projects
  WHERE id = p_project_id AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_actor_identity_user_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: actor identity is required' USING ERRCODE = '42501';
  END IF;

  SELECT public.cloudpilot_lock_active_member(v_org_id, p_actor_identity_user_id) INTO v_role;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Forbidden: insufficient organization permissions' USING ERRCODE = '42501';
  END IF;

  IF p_confirm_project_name IS NULL OR p_confirm_project_name <> v_project_name THEN
    RAISE EXCEPTION 'Confirmation project name does not match this project' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.scans
    WHERE tenant_id = p_tenant_id
      AND project_id = p_project_id
      AND (status IN ('pending', 'running') OR lease_token IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Cannot delete project while a scan is pending or running' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.remediations r
    LEFT JOIN public.remediation_executions e
      ON e.remediation_id = r.id AND e.tenant_id = r.tenant_id
    WHERE r.tenant_id = p_tenant_id
      AND r.project_id = p_project_id
      AND (
        r.status = 'running'
        OR r.lease_token IS NOT NULL
        OR (r.approval_state = 'approved' AND r.status = 'pending')
        OR e.status IN ('queued', 'execution_started', 'commit_verified', 'branch_verified', 'draft_pr_verified', 'manual_review_required', 'reconciliation_in_progress')
        OR e.lease_token_hash IS NOT NULL
        OR e.recovery_lease_hash IS NOT NULL
        OR e.reconciliation_lease_hash IS NOT NULL
        OR e.retry_eligible_at IS NOT NULL
      )
  ) THEN
    RAISE EXCEPTION 'Cannot delete project while a remediation is queued, executing, or awaiting reconciliation' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.runtime_connector_jobs
    WHERE tenant_id = p_tenant_id
      AND project_id = p_project_id
      AND status IN ('queued', 'leased', 'running')
  ) THEN
    RAISE EXCEPTION 'Cannot delete project while a runtime connector job is active' USING ERRCODE = '55000';
  END IF;

  SELECT COUNT(*) INTO v_scans FROM public.scans WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_findings FROM public.findings WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_remediations FROM public.remediations WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_executions FROM public.remediation_executions WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_exec_events FROM public.remediation_execution_events WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_bindings FROM public.project_github_repositories WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_snapshots FROM public.project_discovery_snapshots WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_setups FROM public.project_runtime_setups WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_connectors FROM public.runtime_connectors WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  SELECT COUNT(*) INTO v_adoptions FROM public.project_organization_adoptions WHERE tenant_id = p_tenant_id AND project_id = p_project_id;

  v_counts := jsonb_build_object(
    'scans', v_scans,
    'findings', v_findings,
    'remediations', v_remediations,
    'remediationExecutions', v_executions,
    'remediationExecutionEvents', v_exec_events,
    'repositoryBindings', v_bindings,
    'discoverySnapshots', v_snapshots,
    'runtimeSetups', v_setups,
    'runtimeConnectors', v_connectors,
    'adoptions', v_adoptions
  );

  PERFORM set_config('cloudpilot.project_purge_active', 'on', true);
  PERFORM set_config('cloudpilot.project_purge_project_id', p_project_id, true);
  PERFORM set_config('cloudpilot.project_purge_tenant_id', p_tenant_id, true);

  DELETE FROM public.runtime_connector_jobs WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.runtime_connectors WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.project_runtime_setups WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.project_discovery_snapshots WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.remediation_execution_events WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.remediation_executions WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.remediations WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.project_github_repositories WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.audit_events
  WHERE tenant_id = p_tenant_id
    AND (project_id = p_project_id OR adoption_id IN (
      SELECT id FROM public.project_organization_adoptions WHERE tenant_id = p_tenant_id AND project_id = p_project_id
    ));
  DELETE FROM public.organization_audit_events
  WHERE tenant_id = p_tenant_id
    AND (project_id = p_project_id OR adoption_id IN (
      SELECT id FROM public.project_organization_adoptions WHERE tenant_id = p_tenant_id AND project_id = p_project_id
    ));
  DELETE FROM public.project_organization_adoptions WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.findings WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.scans WHERE tenant_id = p_tenant_id AND project_id = p_project_id;
  DELETE FROM public.projects WHERE id = p_project_id AND tenant_id = p_tenant_id;

  PERFORM set_config('cloudpilot.project_purge_active', '', true);
  PERFORM set_config('cloudpilot.project_purge_project_id', '', true);
  PERFORM set_config('cloudpilot.project_purge_tenant_id', '', true);

  INSERT INTO public.audit_events (
    id, tenant_id, organization_id, project_id, actor_id, actor_identity_user_id,
    action, resource_type, resource_id, metadata_json, created_at
  ) VALUES (
    gen_random_uuid()::text, p_tenant_id, NULL, NULL, p_actor_subject, p_actor_identity_user_id,
    'PROJECT_DELETED', 'project', p_project_id,
    jsonb_build_object('deletedProjectId', p_project_id, 'organizationId', v_org_id, 'name', v_project_name, 'removedCounts', v_counts),
    CURRENT_TIMESTAMP
  );

  INSERT INTO public.organization_audit_events (
    id, organization_id, tenant_id, project_id, actor_type, actor_user_id,
    action, target_type, target_id, metadata, created_at
  ) VALUES (
    gen_random_uuid(), v_org_id, NULL, NULL, 'user', p_actor_identity_user_id,
    'PROJECT_DELETED', 'project', p_project_id,
    jsonb_build_object('deletedProjectId', p_project_id, 'tenantId', p_tenant_id, 'name', v_project_name, 'removedCounts', v_counts),
    CURRENT_TIMESTAMP
  );

  RETURN jsonb_build_object('deletedProjectId', p_project_id, 'projectName', v_project_name, 'removedCounts', v_counts);
END;
$$;

REVOKE ALL ON FUNCTION public.cloudpilot_purge_project(text, text, uuid, text, text) FROM PUBLIC;
DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cloudpilot_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.cloudpilot_purge_project(text, text, uuid, text, text) TO cloudpilot_runtime;
  END IF;
END;
$grant$;
