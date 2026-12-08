import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useApi } from "../api/ApiProvider";
import { getErrorMessage } from "../api/client";
import { useAuth } from "../auth/AuthProvider";
import { hasPermission } from "../auth/permissions";
import { CursorPager } from "../components/CursorPager";
import { ArchitectureDiscoveryPanel } from "../components/ArchitectureDiscoveryPanel";
import { RuntimeSetupWizardPanel } from "../components/RuntimeSetupWizardPanel";
import { RequirementEditor } from "../components/RequirementEditor";
import { SourceObservabilityPanel } from "../components/SourceObservabilityPanel";
import { TelemetryTargetConfigPanel } from "../components/TelemetryTargetConfigPanel";
import { GitHubRepositoryPanel } from "../components/GitHubRepositoryPanel";
import { OrganizationGitHubBindingPanel } from "../components/OrganizationGitHubBindingPanel";
import { EmptyState, ErrorState, Loading, NotFoundState } from "../components/Feedback";
import { StatusBadge } from "../components/StatusBadge";
import { useCursorPage } from "../hooks/useCursorPage";
import { DataTable, PageHeading } from "../layouts/AppShell";
import { formatDate } from "../utils/format";
import type { Project, ProjectDeletionSummary, Scan } from "../types/api";

function hasConfiguredRequirements(expectedModel: unknown): boolean {
  return Boolean(
    expectedModel &&
    typeof expectedModel === "object" &&
    !Array.isArray(expectedModel) &&
    "requirements" in expectedModel &&
    Array.isArray((expectedModel as { requirements?: unknown }).requirements) &&
    (expectedModel as { requirements: unknown[] }).requirements.length > 0
  );
}

export function ProjectDetailPage() {
  const { projectId = "" } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const { roles, capabilities } = useAuth();
  const canDelete = hasPermission(roles, "project:delete", capabilities);
  const canUpdate = hasPermission(roles, "project:update", capabilities);
  const [projectResult, setProjectResult] = useState<{ projectId: string; project?: Project; error?: unknown } | null>(null);
  const currentProjectResult = projectResult?.projectId === projectId ? projectResult : null;
  const project = currentProjectResult?.project ?? null;
  const loadingProject = !currentProjectResult;
  const projectError = currentProjectResult?.error;

  const [scanError, setScanError] = useState<string | null>(null);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [startingScan, setStartingScan] = useState(false);
  const [confirmDeleteScanId, setConfirmDeleteScanId] = useState<string | null>(null);
  const [deletingScanId, setDeletingScanId] = useState<string | null>(null);

  const [showEditForm, setShowEditForm] = useState(false);
  const [editName, setEditName] = useState("");
  const [editRepositoryUrl, setEditRepositoryUrl] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deleteConfirmName, setDeleteConfirmName] = useState("");
  const [deletionSummary, setDeletionSummary] = useState<ProjectDeletionSummary | null>(null);
  const [loadingDeletionSummary, setLoadingDeletionSummary] = useState(false);
  const [deletionSummaryError, setDeletionSummaryError] = useState<string | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState<"archive" | "restore" | "delete" | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [lifecycleNotice, setLifecycleNotice] = useState<string | null>(null);
  const [bindingRevision, setBindingRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void api.getProject(projectId, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setProjectResult({ projectId, project: value });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setProjectResult({ projectId, error });
    });
    return () => controller.abort();
  }, [api, projectId]);

  const loadScans = useCallback((cursor: string | undefined, signal: AbortSignal) => api.listScans(projectId, { cursor, signal }), [api, projectId]);
  const scans = useCursorPage(projectId, loadScans);

  const isArchived = Boolean(project?.archivedAt);
  const canMutateProject = canUpdate && !isArchived;
  const hasRequirements = hasConfiguredRequirements(project?.expectedModel);
  const incompleteMetricIds = (() => {
    const exp = project?.expectedModel as { requirements?: Array<{ id?: string; signal?: string }> } | null | undefined;
    const tgt = project?.targetConfig as { metricConfigs?: Record<string, unknown>; sourceAnalysis?: { metricConfigs?: Record<string, unknown> } } | null | undefined;
    if (!exp || !Array.isArray(exp.requirements)) return [];
    const cfgs = tgt?.metricConfigs ?? {};
    const srcCfgs = tgt?.sourceAnalysis?.metricConfigs ?? {};
    return exp.requirements
      .filter((r) => r.signal === "metric" && typeof r.id === "string" && !cfgs[r.id] && !srcCfgs[r.id])
      .map((r) => r.id as string);
  })();
  const canStartScan = hasPermission(roles, "scan:create", capabilities) && !isArchived && hasRequirements;

  function openEditForm() {
    if (!project) return;
    setEditName(project.name);
    setEditRepositoryUrl(project.repositoryUrl ?? "");
    setEditError(null);
    setLifecycleError(null);
    setShowEditForm(true);
  }

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || savingEdit) return;
    const trimmedName = editName.trim();
    const trimmedRepo = editRepositoryUrl.trim();
    if (!trimmedName) {
      setEditError("Project name is required.");
      return;
    }
    if (trimmedName.length > 100) {
      setEditError("Project name cannot exceed 100 characters.");
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    setLifecycleNotice(null);
    try {
      const updated = await api.updateProject(projectId, {
        name: trimmedName,
        repositoryUrl: trimmedRepo ? trimmedRepo : null
      });
      setProjectResult({ projectId, project: updated });
      setShowEditForm(false);
      setLifecycleNotice("Project details updated.");
    } catch (error) {
      setEditError(getErrorMessage(error));
    } finally {
      setSavingEdit(false);
    }
  }

  async function archiveProject() {
    if (lifecycleBusy) return;
    setLifecycleBusy("archive");
    setLifecycleError(null);
    setLifecycleNotice(null);
    try {
      const result = await api.archiveProject(projectId);
      setProjectResult({ projectId, project: result.project });
      setShowEditForm(false);
      setShowDeleteDialog(false);
      setLifecycleNotice("Project archived. Historical scans, findings, remediations, and audit evidence remain preserved in read-only mode.");
    } catch (error) {
      setLifecycleError(getErrorMessage(error));
    } finally {
      setLifecycleBusy(null);
    }
  }

  async function restoreProject() {
    if (lifecycleBusy) return;
    setLifecycleBusy("restore");
    setLifecycleError(null);
    setLifecycleNotice(null);
    try {
      const result = await api.restoreProject(projectId);
      setProjectResult({ projectId, project: result.project });
      setLifecycleNotice("Project restored to active status.");
    } catch (error) {
      setLifecycleError(getErrorMessage(error));
    } finally {
      setLifecycleBusy(null);
    }
  }

  function openDeleteDialog() {
    setLifecycleError(null);
    setDeleteConfirmName("");
    setDeletionSummary(null);
    setDeletionSummaryError(null);
    setShowDeleteDialog(true);
    if (typeof api.getProjectDeletionSummary !== "function") return;
    setLoadingDeletionSummary(true);
    void api.getProjectDeletionSummary(projectId)
      .then((summary) => setDeletionSummary(summary))
      .catch((error: unknown) => setDeletionSummaryError(getErrorMessage(error)))
      .finally(() => setLoadingDeletionSummary(false));
  }

  async function confirmDeleteProject() {
    if (lifecycleBusy || !project || deleteConfirmName !== project.name) return;
    setLifecycleBusy("delete");
    setLifecycleError(null);
    setLifecycleNotice(null);
    try {
      await api.deleteProject(projectId, deleteConfirmName);
      navigate("/projects", { replace: true });
    } catch (error) {
      setLifecycleError(getErrorMessage(error));
      setShowDeleteDialog(false);
    } finally {
      setLifecycleBusy(null);
    }
  }

  async function startScan() {
    if (startingScan || isArchived) return;
    if (!hasRequirements) {
      setScanError("Configure at least one observability requirement in Expected Observability Model before starting a scan.");
      return;
    }
    if (incompleteMetricIds.length > 0) {
      setScanError(`Cannot start scan: metric requirement(s) [${incompleteMetricIds.join(", ")}] are missing evaluation configuration. Reconcile them in Architecture discovery or edit them in Saved observability requirements.`);
      return;
    }
    setStartingScan(true);
    setScanError(null);
    setScanNotice(null);
    try {
      await api.startScan(projectId);
      setScanNotice("Scan triggered.");
      scans.refresh();
    } catch (error) {
      setScanError(getErrorMessage(error));
    } finally {
      setStartingScan(false);
    }
  }

  async function handleDeleteScan(scan: Scan) {
    if (deletingScanId) return;
    setDeletingScanId(scan.id);
    setScanError(null);
    setScanNotice(null);
    try {
      await api.deleteScan(projectId, scan.id);
      setConfirmDeleteScanId(null);
      setScanNotice(`Historical scan ${scan.id} deleted.`);
      scans.refresh();
    } catch (error) {
      setScanError(getErrorMessage(error));
      setConfirmDeleteScanId(null);
    } finally {
      setDeletingScanId(null);
    }
  }

  async function refreshProject() {
    const refreshed = await api.getProject(projectId);
    setProjectResult({ projectId, project: refreshed });
  }

  if (loadingProject) return <Loading label="Loading project" />;
  if (projectError) return <ErrorState error={projectError} />;
  if (!project) return <NotFoundState label="Project" />;

  return <>
    <PageHeading title={project.name} description={project.repositoryUrl ?? "No repository URL is configured."}
      actions={<>
        {hasPermission(roles, "scan:create", capabilities) && !isArchived && (
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => void startScan()}
            disabled={startingScan || lifecycleBusy !== null || !canStartScan}
            title={hasRequirements ? "Start a new verification scan" : "Configure observability requirements before starting a scan"}
          >
            {startingScan ? "Starting…" : "Start scan"}
          </button>
        )}
        {canMutateProject && (
          <button className="btn btn-outline-secondary" type="button" onClick={() => (showEditForm ? setShowEditForm(false) : openEditForm())} disabled={lifecycleBusy !== null}>
            {showEditForm ? "Close edit" : "Edit project"}
          </button>
        )}
        {canUpdate && !isArchived && (
          <button className="btn btn-outline-warning" type="button" onClick={() => void archiveProject()} disabled={lifecycleBusy !== null}>
            {lifecycleBusy === "archive" ? "Archiving…" : "Archive project"}
          </button>
        )}
        {canUpdate && isArchived && (
          <button className="btn btn-outline-primary" type="button" onClick={() => void restoreProject()} disabled={lifecycleBusy !== null}>
            {lifecycleBusy === "restore" ? "Restoring…" : "Restore project"}
          </button>
        )}
        {canDelete && (
          <button className="btn btn-outline-danger" type="button" onClick={() => openDeleteDialog()} disabled={lifecycleBusy !== null}>
            Delete project
          </button>
        )}
      </>} />

    {isArchived && (
      <div className="alert alert-warning" role="status">
        <strong>Archived project (archived {formatDate(project.archivedAt ?? null)}).</strong> This project is read-only. Historical scans, findings, remediation artifacts, and audit records remain preserved. Restore the project to edit configuration or run new scans.
      </div>
    )}
    {!isArchived && !hasRequirements && (
      <div className="alert alert-info" role="status">
        <strong>Observability setup required before scanning.</strong> This project does not have any expected observability requirements configured yet. Use GitHub onboarding discovery, local manifest/source analysis, or the Requirement Editor below before starting a scan.
      </div>
    )}
    {!isArchived && incompleteMetricIds.length > 0 && (
      <div className="alert alert-warning" role="status">
        <strong>Metric evaluation configuration required before scanning.</strong>{" "}
        {incompleteMetricIds.length} saved metric requirement(s) (<code>{incompleteMetricIds.join(", ")}</code>) are missing their service/route evaluation config.
        Confirm them in <strong>Architecture &amp; observability discovery</strong> above (pre-selected for reconciliation) or click <strong>Edit</strong> in <strong>Saved observability requirements</strong>.
      </div>
    )}
    {lifecycleError && <div className="alert alert-danger" role="alert">{lifecycleError}</div>}
    {lifecycleNotice && <div className="alert alert-success" role="status">{lifecycleNotice}</div>}
    {scanError && <div className="alert alert-danger" role="alert">{scanError}</div>}
    {scanNotice && <div className="alert alert-success" role="status">{scanNotice}</div>}

    {showDeleteDialog && (
      <section className="surface-panel border border-danger mb-3" role="dialog" aria-modal="false" aria-labelledby="delete-project-dialog-title">
        <h2 id="delete-project-dialog-title" className="text-danger">Confirm permanent project deletion</h2>
        <p className="mb-2">
          Permanently deleting <strong>{project.name}</strong> removes the project and its associated CloudPilot records from the database. This action cannot be undone.
        </p>
        {loadingDeletionSummary && <p className="small text-muted mb-2">Loading associated data summary…</p>}
        {deletionSummaryError && <div className="alert alert-warning py-2 small mb-2">{deletionSummaryError}</div>}
        {deletionSummary && (
          <div className="mb-3">
            <div className="small fw-semibold mb-1">Associated data that will be removed:</div>
            <ul className="small text-muted mb-2">
              <li>Scans: {deletionSummary.counts.scans} · Findings: {deletionSummary.counts.findings}</li>
              <li>Remediation proposals: {deletionSummary.counts.remediations} · Remediation executions: {deletionSummary.counts.remediationExecutions}</li>
              <li>Repository bindings: {deletionSummary.counts.repositoryBindings} · Discovery snapshots: {deletionSummary.counts.discoverySnapshots}</li>
              <li>Runtime setups: {deletionSummary.counts.runtimeSetups} · Runtime connectors: {deletionSummary.counts.runtimeConnectors} · Organization adoptions: {deletionSummary.counts.adoptions}</li>
            </ul>
            {!deletionSummary.canDelete && deletionSummary.blockedReason && (
              <div className="alert alert-warning py-2 small mb-2" role="alert">{deletionSummary.blockedReason}</div>
            )}
          </div>
        )}
        <ul className="small text-muted mb-3">
          <li>Shared organizations, GitHub App installations, credentials, other projects, and external GitHub repositories, branches, pull requests, or customer containers are <strong>never</strong> deleted.</li>
          <li>Minimal deletion audit metadata (<code>PROJECT_DELETED</code>) is retained for accountability.</li>
        </ul>
        <div className="mb-3">
          <label className="form-label small fw-semibold" htmlFor="confirm-delete-project-name">
            Type <code>{project.name}</code> to confirm permanent deletion
          </label>
          <input
            id="confirm-delete-project-name"
            className="form-control form-control-sm"
            value={deleteConfirmName}
            disabled={lifecycleBusy !== null || (deletionSummary !== null && !deletionSummary.canDelete)}
            placeholder={project.name}
            onChange={(event) => setDeleteConfirmName(event.target.value)}
          />
        </div>
        <div className="d-flex flex-wrap gap-2">
          <button
            className="btn btn-danger"
            type="button"
            disabled={
              lifecycleBusy !== null ||
              deleteConfirmName !== project.name ||
              (deletionSummary !== null && !deletionSummary.canDelete)
            }
            onClick={() => void confirmDeleteProject()}
          >
            {lifecycleBusy === "delete" ? "Deleting…" : "Confirm permanent delete"}
          </button>
          {canUpdate && !isArchived && (
            <button className="btn btn-outline-warning" type="button" disabled={lifecycleBusy !== null} onClick={() => void archiveProject()}>
              {lifecycleBusy === "archive" ? "Archiving…" : "Archive instead"}
            </button>
          )}
          <button className="btn btn-outline-secondary" type="button" disabled={lifecycleBusy !== null} onClick={() => setShowDeleteDialog(false)}>
            Cancel
          </button>
        </div>
      </section>
    )}

    {showEditForm && canMutateProject && (
      <section className="surface-panel mb-3" aria-labelledby="edit-project-heading">
        <h2 id="edit-project-heading">Edit project details</h2>
        <form onSubmit={(event) => void submitEdit(event)}>
          <div className="row g-3">
            <div className="col-md-5">
              <label className="form-label" htmlFor="edit-project-name">Project name</label>
              <input id="edit-project-name" className="form-control" value={editName} maxLength={100} required onChange={(event) => setEditName(event.target.value)} />
            </div>
            <div className="col-md-7">
              <label className="form-label" htmlFor="edit-repository-url">Repository URL <span className="text-muted">(optional — leave blank to clear)</span></label>
              <input id="edit-repository-url" className="form-control" type="url" placeholder="https://github.com/owner/repository" value={editRepositoryUrl} onChange={(event) => setEditRepositoryUrl(event.target.value)} />
            </div>
          </div>
          {editError && <div className="alert alert-danger mt-3 mb-0" role="alert">{editError}</div>}
          <div className="form-actions">
            <button className="btn btn-primary" type="submit" disabled={savingEdit}>{savingEdit ? "Saving…" : "Save changes"}</button>
            <button className="btn btn-outline-secondary" type="button" disabled={savingEdit} onClick={() => setShowEditForm(false)}>Cancel</button>
          </div>
        </form>
      </section>
    )}

    <OrganizationGitHubBindingPanel projectId={projectId} readOnly={isArchived} onBindingChanged={() => setBindingRevision((rev) => rev + 1)} />
    <ArchitectureDiscoveryPanel key={bindingRevision} projectId={projectId} existingExpectedModel={project.expectedModel} existingTargetConfig={project.targetConfig}
      canUpdate={canMutateProject} onSaved={() => { void refreshProject(); }} />
    <RequirementEditor projectId={projectId} model={project.expectedModel} targetConfig={project.targetConfig}
      canUpdate={canMutateProject} onSaved={() => { void refreshProject(); }} />
    <RuntimeSetupWizardPanel key={`runtime-${bindingRevision}`} projectId={projectId} existingTargetConfig={project.targetConfig} existingExpectedModel={project.expectedModel}
      canUpdate={canMutateProject} onSaved={() => { void refreshProject(); }} onStartScan={() => { void startScan(); }} />
    <details className="surface-panel mb-3">
      <summary className="fw-semibold">Advanced &amp; legacy settings (manual source upload, raw telemetry JSON, legacy repo URL)</summary>
      <div className="mt-3 d-flex flex-column gap-3">
        <GitHubRepositoryPanel projectId={projectId} currentUrl={project.repositoryUrl} canUpdate={canMutateProject}
          onSaved={() => { void refreshProject(); }} />
        <SourceObservabilityPanel projectId={projectId} existingExpectedModel={project.expectedModel} canUpdate={canMutateProject}
          onSaved={() => { void refreshProject(); }} />
        <TelemetryTargetConfigPanel projectId={projectId} current={project.targetConfig} expectedModel={project.expectedModel}
          canUpdate={canMutateProject} onSaved={() => { void refreshProject(); }} />
      </div>
    </details>

    <section className="surface-panel">
      <div className="section-heading d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div>
          <h2>Scan history</h2>
          <p>Scans are asynchronous. Active scans and scans referenced by remediation evidence are protected from deletion.</p>
        </div>
        <button className="btn btn-sm btn-outline-secondary" type="button" disabled={scans.loading} onClick={() => scans.refresh()}>
          {scans.loading ? "Refreshing…" : "Refresh scans"}
        </button>
      </div>
      {scans.error != null && <ErrorState error={scans.error} onRetry={scans.refresh} />}
      {scans.loading && !scans.page ? <Loading label="Loading scans" /> : scans.page?.items.length === 0 ?
        <EmptyState title="No scans on this page" detail={scans.canGoBack ? "This cursor page returned no scans." : "Start a scan to evaluate the configured observability requirements."} /> :
        scans.page && <DataTable><thead><tr><th>Status</th><th>Started</th><th>Finished</th><th>Attempt</th><th>Actions</th></tr></thead><tbody>
          {scans.page.items.map((scan) => {
            const isActiveScan = scan.status === "pending" || scan.status === "running";
            const isAdoptedRecord = scan.recordOrigin === "organization_adoption";
            const deleteDisabled = isActiveScan || isAdoptedRecord || deletingScanId !== null;
            return <tr key={scan.id}>
              <td>
                <StatusBadge status={scan.status} />
                {isAdoptedRecord && <div className="small text-muted mt-1">Organization-adopted provenance record</div>}
                {scan.error && <div className="small text-danger mt-1">{scan.error}</div>}
              </td>
              <td>{formatDate(scan.startedAt ?? scan.createdAt)}</td>
              <td>{formatDate(scan.completedAt)}</td>
              <td>{scan.attemptCount}</td>
              <td>
                <div className="d-flex flex-wrap gap-2 align-items-center">
                  <Link className="btn btn-sm btn-outline-secondary" to={`/projects/${encodeURIComponent(projectId)}/scans/${encodeURIComponent(scan.id)}`}>View findings</Link>
                  {canDelete && !isArchived && (
                    confirmDeleteScanId === scan.id ? <>
                      <button className="btn btn-sm btn-danger" type="button" disabled={deletingScanId !== null} onClick={() => void handleDeleteScan(scan)}>
                        {deletingScanId === scan.id ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button className="btn btn-sm btn-outline-secondary" type="button" disabled={deletingScanId !== null} onClick={() => setConfirmDeleteScanId(null)}>
                        Cancel
                      </button>
                    </> : (
                      <button
                        className="btn btn-sm btn-outline-danger"
                        type="button"
                        disabled={deleteDisabled}
                        title={isActiveScan ? "Active scans cannot be deleted." : isAdoptedRecord ? "Adopted provenance records cannot be deleted." : "Delete historical scan"}
                        onClick={() => { setScanError(null); setConfirmDeleteScanId(scan.id); }}
                      >
                        Delete scan
                      </button>
                    )
                  )}
                </div>
              </td>
            </tr>;
          })}
        </tbody></DataTable>}
      {scans.page && <CursorPager hasMore={scans.page.hasMore} canGoBack={scans.canGoBack} loading={scans.loading} onPrevious={scans.previous} onNext={scans.next} />}
    </section>
  </>;
}
